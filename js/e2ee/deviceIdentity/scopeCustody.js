import {
    E2EE_SCOPE_CUSTODY_DB_NAME,
    E2EE_SCOPE_CUSTODY_DB_VERSION,
    E2EE_SCOPE_CUSTODY_STORE,
    E2EE_SCOPE_CUSTODY_PURGE_STORE,
    e2eeScopeCustodyLockNames,
    e2eeScopeLocalStorageKeys,
    e2eeScopeRowKeyPrefix
} from '../e2eeStorageSchema.js';
import { createDeviceIdentityProfileStorage } from './profileStorage.js';

const tupleFields = ['profileStorageId', 'sealedStorageKey', 'deviceId'];
function exact(value, keys) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}
function validTuple(value) {
    return typeof value.profileStorageId === 'string' && value.profileStorageId.length > 0
        && ['sealedStorageKey', 'deviceId'].every((key) => value[key] === null || typeof value[key] === 'string');
}
function validateRecord(value, scope) {
    if (!exact(value, ['schemaVersion', 'scopeKey', 'serverProfileId', 'userId', 'revision', 'active', 'retained'])
        || value.schemaVersion !== 1 || value.scopeKey !== scope.scopeKey
        || value.serverProfileId !== scope.serverProfileId || value.userId !== scope.userId
        || !Number.isSafeInteger(value.revision) || value.revision < 1
        || !(value.active === null || (exact(value.active, tupleFields) && validTuple(value.active)))
        || !Array.isArray(value.retained)
        || !value.retained.every((item) => exact(item, [...tupleFields, 'candidateId', 'origin', 'retainedAt'])
            && validTuple(item) && typeof item.candidateId === 'string'
            && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.candidateId)
            && ['legacy-local-storage', 'replaced', 'seal-migration'].includes(item.origin)
            && typeof item.retainedAt === 'string' && new Date(item.retainedAt).toISOString() === item.retainedAt)) {
        throw new Error('[E2eeScopeCustody] stored scope record is invalid');
    }
    if (new Set(value.retained.map((item) => item.candidateId)).size !== value.retained.length) {
        throw new Error('[E2eeScopeCustody] duplicate retained candidate');
    }
    return value;
}
function tuple(value) {
    return Object.fromEntries(tupleFields.map((key) => [key, value[key]]));
}
function sameTuple(a, b) {
    return a !== null && b !== null && tupleFields.every((key) => a[key] === b[key]);
}
function frozen(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(frozen);
        Object.freeze(value);
    }
    return value;
}
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

export function createE2eeScopeCustody({ indexedDB, locks, getLocalStorageItem, removeLocalStorageItem,
    electronBridge, randomUUID, now } = {}) {
    if (typeof indexedDB?.open !== 'function' || typeof locks?.request !== 'function') {
        throw new Error('[E2eeScopeCustody] IndexedDB and Web Locks are required');
    }
    for (const [name, fn] of Object.entries({ getLocalStorageItem, removeLocalStorageItem, randomUUID, now })) {
        if (typeof fn !== 'function') throw new Error(`[E2eeScopeCustody] ${name} is required`);
    }
    const bridge = createDeviceIdentityProfileStorage({ electronBridge });
    function legacyTuple(scope) {
        const values = e2eeScopeLocalStorageKeys(scope.serverProfileId, scope.userId).map(getLocalStorageItem);
        return values.every(value => value === null) ? null : {
            profileStorageId: values[0] === null ? scope.scopeKey : values[0], sealedStorageKey: values[1], deviceId: values[2]
        };
    }
    function removeLegacyTuple(scope, selected) {
        if (!sameTuple(selected, legacyTuple(scope))) return;
        for (const key of e2eeScopeLocalStorageKeys(scope.serverProfileId, scope.userId)) {
            removeLocalStorageItem(key);
            if (getLocalStorageItem(key) !== null) throw new Error('[E2eeScopeCustody] legacy pointer survived removal');
        }
    }
    async function fingerprint(value) {
        const bytes = new TextEncoder().encode(JSON.stringify(tuple(value)));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    function openDatabase() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(E2EE_SCOPE_CUSTODY_DB_NAME, E2EE_SCOPE_CUSTODY_DB_VERSION);
            request.onupgradeneeded = () => {
                for (const name of [E2EE_SCOPE_CUSTODY_STORE, E2EE_SCOPE_CUSTODY_PURGE_STORE]) {
                    if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'scopeKey' });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
            request.onblocked = () => reject(new Error('[E2eeScopeCustody] database open blocked'));
        });
    }
    async function transaction(mode, work) {
        const database = await openDatabase();
        try {
            return await new Promise((resolve, reject) => {
                const tx = mode === 'readwrite'
                    ? database.transaction([E2EE_SCOPE_CUSTODY_STORE, E2EE_SCOPE_CUSTODY_PURGE_STORE], 'readwrite', { durability: 'strict' })
                    : database.transaction([E2EE_SCOPE_CUSTODY_STORE, E2EE_SCOPE_CUSTODY_PURGE_STORE], 'readonly');
                let result;
                let failure;
                tx.oncomplete = () => resolve(result);
                tx.onerror = () => reject(failure ?? tx.error);
                tx.onabort = () => {
                    if (result?.status === 'superseded') resolve(result);
                    else reject(failure ?? tx.error ?? new Error('[E2eeScopeCustody] transaction aborted'));
                };
                const request = tx.objectStore(E2EE_SCOPE_CUSTODY_STORE).get(work.scopeKey);
                request.onsuccess = () => {
                    try {
                        result = work.readRecord(request.result, tx.objectStore(E2EE_SCOPE_CUSTODY_STORE), tx.objectStore(E2EE_SCOPE_CUSTODY_PURGE_STORE));
                        if (result?.status === 'superseded') tx.abort();
                    }
                    catch (error) { failure = error; tx.abort(); }
                };
            });
        } finally { database.close(); }
    }
    function retained(value, origin) {
        const timestamp = now();
        return { ...tuple(value), candidateId: randomUUID(), origin,
            retainedAt: new Date(timestamp).toISOString() };
    }
    async function acquireScope({ serverProfileId, userId, takeOver = false }, reconcileLegacy) {
        const scopeKey = e2eeScopeRowKeyPrefix(serverProfileId, userId);
        const scope = { scopeKey, serverProfileId, userId };
        const names = e2eeScopeCustodyLockNames(serverProfileId, userId);
        const admission = deferred();
        const custodyDone = deferred();
        const writerDone = deferred();
        const lost = deferred();
        let current = true;
        let released = false;
        let committed;
        let writerRequest;
        let releasePromise;
        let custodyGranted = false;
        let callbackFailure;
        let custodyLoss = null;
        let txInvalid = false;
        const keyOperationOwner = new AbortController();
        const keyOperations = new Set();
        function fenceKeyOperations() {
            if (!keyOperationOwner.signal.aborted) keyOperationOwner.abort(new Error('[E2eeScopeCustody] key operation owner retired'));
        }
        async function keyOperation(work) {
            if (keyOperationOwner.signal.aborted) return { status: 'superseded' };
            const operation = work(keyOperationOwner.signal).then(
                value => (keyOperationOwner.signal.aborted ? { status: 'superseded' } : value),
                error => {
                    if (keyOperationOwner.signal.aborted) return { status: 'superseded' };
                    throw error;
                });
            keyOperations.add(operation);
            try { return await operation; } finally { keyOperations.delete(operation); }
        }
        const custodyRequest = locks.request(names.custody, takeOver ? { mode: 'exclusive', steal: true }
            : { mode: 'exclusive', ifAvailable: true }, async (lock) => {
            if (!lock) { admission.resolve({ status: 'held-elsewhere' }); return; }
            custodyGranted = true;
            try {
                writerRequest = locks.request(names.writer, { mode: 'exclusive' }, async () => {
                    try {
                        const stored = await transaction('readonly', { scopeKey, readRecord: (record) => record });
                        if (stored !== undefined) {
                            try { validateRecord(stored, scope); }
                            catch (error) { admission.resolve({ status: 'record-invalid', error }); return; }
                            committed = frozen(stored);
                        } else committed = null;
                        const purgeState = await transaction('readwrite', { scopeKey, readRecord: (_record, _store, purges) => {
                            const request = purges.get(scopeKey);
                            const result = { fingerprints: [] };
                            request.onsuccess = () => {
                                const marker = request.result;
                                if (marker === undefined) return;
                                if (exact(marker, ['scopeKey'])) {
                                    purges.put({ scopeKey, schemaVersion: 2, fingerprints: [] });
                                    return;
                                }
                                if (!exact(marker, ['scopeKey', 'schemaVersion', 'fingerprints']) || marker.schemaVersion !== 2
                                    || !Array.isArray(marker.fingerprints) || !marker.fingerprints.every(value => /^[0-9a-f]{64}$/.test(value))) {
                                    admission.resolve({ status: 'record-invalid', error: new Error('[E2eeScopeCustody] purge marker is invalid') });
                                    txInvalid = true;
                                    return;
                                }
                                result.fingerprints = marker.fingerprints;
                            };
                            return result;
                        } });
                        if (txInvalid) return;
                        if (reconcileLegacy) {
                            const legacy = legacyTuple(scope);
                            if (legacy !== null && purgeState.fingerprints.includes(await fingerprint(legacy))) {
                                removeLegacyTuple(scope, legacy);
                            }
                            await reconcile();
                        }
                        if (!current) { admission.resolve({ status: 'held-elsewhere' }); return; }
                        admission.resolve({ status: 'held', lease });
                        await writerDone.promise;
                    } catch (error) { admission.reject(error); }
                });
                await writerRequest;
                await custodyDone.promise;
            } catch (error) {
                callbackFailure = error;
                throw error;
            }
        });
        custodyRequest.catch((error) => {
            if (custodyGranted && error !== callbackFailure) {
                custodyLoss = { error };
                current = false;
                fenceKeyOperations();
                lost.resolve({ reason: 'taken-over' });
            } else admission.reject(error);
        });
        async function write(change) {
            if (!current || released) return { status: 'superseded' };
            const expectedRevision = committed?.revision ?? 0;
            const result = await transaction('readwrite', { scopeKey, readRecord: (record, store) => {
                if (!current || released || (record?.revision ?? 0) !== expectedRevision) return { status: 'superseded' };
                if (record !== undefined) validateRecord(record, scope);
                const next = { schemaVersion: 1, ...scope, revision: expectedRevision + 1,
                    active: committed?.active ?? null, retained: committed?.retained ?? [], ...change };
                validateRecord(next, scope);
                if (record === undefined) store.add(next); else store.put(next);
                return { status: 'committed', record: next };
            } });
            if (result.status === 'committed') committed = frozen(result.record);
            return current && !released ? result : { status: 'superseded' };
        }
        async function reconcile() {
            const keys = e2eeScopeLocalStorageKeys(serverProfileId, userId);
            const values = keys.map(getLocalStorageItem);
            const legacy = values.every((value) => value === null) ? null
                : { profileStorageId: values[0] === null ? scopeKey : values[0], sealedStorageKey: values[1], deviceId: values[2] };
            if (committed === null) {
                const result = await write({ active: legacy });
                if (result.status !== 'committed') return;
            } else if (legacy !== null && ![committed.active, ...committed.retained].some((item) => sameTuple(item, legacy))) {
                const result = await write({ retained: [...committed.retained, retained(legacy, 'legacy-local-storage')] });
                if (result.status !== 'committed') return;
            }
            if (legacy !== null && [committed.active, ...committed.retained].some((item) => sameTuple(item, legacy))) {
                keys.forEach((key, index) => {
                    if (values[index] !== null && getLocalStorageItem(key) === values[index]) {
                        removeLocalStorageItem(key);
                        if (getLocalStorageItem(key) !== null) throw new Error('[E2eeScopeCustody] legacy pointer survived removal');
                    }
                });
            }
        }
        function unreadable() {
            const error = new Error('E2EE_SEALED_STORAGE_KEY_UNREADABLE: existing encrypted storage cannot be opened');
            error.code = 'E2EE_SEALED_STORAGE_KEY_UNREADABLE';
            return error;
        }
        function assertAdmitted(assertCurrent) {
            assertCurrent?.();
            return current && !released;
        }
        const lease = Object.freeze({
            snapshot: () => committed,
            lost: lost.promise,
            candidates: () => frozen([...(committed.active ? [{ ...committed.active, candidateId: null }] : []), ...committed.retained]),
            async openOrCreate({ allowCreate = true, assertCurrent, candidateId = null } = {}) {
                if (!assertAdmitted(assertCurrent)) return { status: 'superseded' };
                const selected = candidateId === null ? committed.active
                    : committed.retained.find((item) => item.candidateId === candidateId);
                if (selected) {
                    if (selected.sealedStorageKey === null) throw unreadable();
                    const opened = await keyOperation(signal => bridge.openSealedStorageKey(serverProfileId, userId, selected.sealedStorageKey, signal));
                    if (!assertAdmitted(assertCurrent) || opened?.status === 'superseded') return { status: 'superseded' };
                    if (opened.status !== 'Opened') return opened;
                    if (opened.sealedStorageKey !== selected.sealedStorageKey) {
                        const migrationBytes = new TextEncoder().encode(JSON.stringify([
                            candidateId, tuple({ ...selected, sealedStorageKey: opened.storageKey })
                        ]));
                        const migrationDigest = await crypto.subtle.digest('SHA-256', migrationBytes);
                        const keyIdentity = Array.from(new Uint8Array(migrationDigest), byte => byte.toString(16).padStart(2, '0')).join('');
                        if (!assertAdmitted(assertCurrent)) return { status: 'superseded' };
                        const migrationId = selected.origin === 'seal-migration' ? candidateId
                            : `${keyIdentity.slice(0, 8)}-${keyIdentity.slice(8, 12)}-${keyIdentity.slice(12, 16)}-${keyIdentity.slice(16, 20)}-${keyIdentity.slice(20, 32)}`;
                        const archived = { ...retained(selected, 'seal-migration'), candidateId: migrationId };
                        const retainedTuples = committed.retained.map(item => item.candidateId === candidateId
                            ? { ...item, sealedStorageKey: opened.sealedStorageKey } : item);
                        if (!committed.retained.some(item => item.candidateId === migrationId)) retainedTuples.push(archived);
                        const result = await write(candidateId === null
                            ? { active: { ...selected, sealedStorageKey: opened.sealedStorageKey }, retained: retainedTuples }
                            : { retained: retainedTuples });
                        if (!assertAdmitted(assertCurrent) || result.status !== 'committed') return { status: 'superseded' };
                    }
                    return { profileStorageId: selected.profileStorageId, storageKey: opened.storageKey };
                }
                if (candidateId !== null || committed.retained.length > 0) throw unreadable();
                if (!allowCreate) {
                    const error = new Error('E2EE_SEALED_STORAGE_KEY_MISSING: sealed E2EE storage key is missing');
                    error.code = 'E2EE_SEALED_STORAGE_KEY_MISSING';
                    throw error;
                }
                const created = await keyOperation(signal => bridge.createProfileStorageKey(serverProfileId, userId, signal));
                if (!assertAdmitted(assertCurrent)) return { status: 'superseded' };
                if (created.status !== 'Opened') return created;
                const result = await write({ active: { profileStorageId: scopeKey, sealedStorageKey: created.sealedStorageKey, deviceId: null } });
                if (!assertAdmitted(assertCurrent)) return { status: 'superseded' };
                return result.status === 'committed' ? { profileStorageId: committed.active.profileStorageId, storageKey: created.storageKey } : result;
            },
            async createFresh({ reason, assertCurrent } = {}) {
                if (!['first-device', 'identity-replacement', 'identity-format-reset'].includes(reason)) throw new Error('[E2eeScopeCustody] fresh creation reason is required');
                if (!assertAdmitted(assertCurrent)) return { status: 'superseded' };
                if (reason === 'first-device' && (committed.active !== null || committed.retained.length > 0)) throw unreadable();
                const created = await keyOperation(signal => bridge.createProfileStorageKey(serverProfileId, userId, signal));
                if (!assertAdmitted(assertCurrent)) return { status: 'superseded' };
                if (created.status !== 'Opened') return created;
                const profileStorageId = `${scopeKey}:fresh:${randomUUID()}`;
                const retainedTuples = committed.active === null ? committed.retained
                    : [...committed.retained, retained(committed.active, 'replaced')];
                const result = await write({ active: { profileStorageId, sealedStorageKey: created.sealedStorageKey, deviceId: null }, retained: retainedTuples });
                if (!assertAdmitted(assertCurrent)) return { status: 'superseded' };
                return result.status === 'committed' ? { profileStorageId, storageKey: created.storageKey } : result;
            },
            async promote(candidateId) {
                const candidate = committed.retained.find((item) => item.candidateId === candidateId);
                if (!candidate) throw new Error('[E2eeScopeCustody] retained candidate does not exist');
                const retainedTuples = committed.retained.filter((item) => item.candidateId !== candidateId);
                if (committed.active !== null) retainedTuples.push(retained(committed.active, 'replaced'));
                return write({ active: tuple(candidate), retained: retainedTuples });
            },
            async storeActiveDeviceId(deviceId) {
                if (typeof deviceId !== 'string' || !deviceId || committed.active === null) throw new Error('[E2eeScopeCustody] active tuple and device id are required');
                return write({ active: { ...committed.active, deviceId } });
            },
            release() {
                if (releasePromise) return releasePromise;
                released = true;
                current = false;
                fenceKeyOperations();
                releasePromise = Promise.allSettled([...keyOperations]).then(async () => {
                    writerDone.resolve();
                    custodyDone.resolve();
                    const results = await Promise.allSettled([writerRequest, custodyRequest]);
                    for (const result of results) {
                        if (result.status === 'rejected' && (custodyLoss === null || result.reason !== custodyLoss.error)) throw result.reason;
                    }
                });
                return releasePromise;
            }
        });
        try {
            const outcome = await admission.promise;
            if (outcome.status !== 'held') await lease.release();
            return outcome;
        } catch (error) {
            await lease.release();
            throw error;
        }
    }
    function acquire(options) {
        return acquireScope(options, true);
    }
    return Object.freeze({ acquire });
}

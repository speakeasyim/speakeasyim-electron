import { RECOVERY_RECORD_FIELDS, RECOVERY_HISTORY_SKIP_COPY, normalizeRecord } from './recoveryContracts.js';
import { defineRecordKind, readRecord, ValidationRefusal } from './clientRecordContract.js';

const setupStates = new Set(['key-shown', 'pending-finish', 'unknown', 'custody', 'uploading', 'usable']);
const restoreStates = new Set(['registered', 'active', 'complete']);
const fields = ['version', 'kind', 'userId', 'state', 'revision', 'ackedRevision', 'registration', 'registrationHistory', 'pendingUpload', 'restore', 'keys'];

function refuse(message) {
    throw new ValidationRefusal('record_invalid', message);
}

function exact(value, names) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).length !== names.length || names.some(name => !Object.hasOwn(value, name))) refuse('Invalid recovery record fields');
}

function text(value) {
    if (typeof value !== 'string' || value.length === 0) refuse('Invalid recovery record identity');
}

export const RECOVERY_HISTORY_RESTORE_SKIP_REASONS = Object.freeze([...Object.keys(RECOVERY_HISTORY_SKIP_COPY), 'unreadable', 'mismatch', 'import-failed']);

function validateRestore(restore) {
    exact(restore, ['state', 'intent']);
    if (!restoreStates.has(restore.state)) refuse('Invalid restore state');
    const intent = restore.intent;
    exact(intent, ['recordId', 'afterEventId', 'rooms', 'outcome']);
    text(intent.recordId);
    if (intent.afterEventId !== null && (!Number.isSafeInteger(intent.afterEventId) || intent.afterEventId < 1)) refuse('Invalid restore cursor');
    if (restore.state !== 'active' && intent.afterEventId !== null) refuse('Unexpected restore cursor');
    if (restore.state === 'complete' ? !['complete', 'record-inactive'].includes(intent.outcome) : intent.outcome !== null) refuse('Invalid restore outcome');
    if (!Array.isArray(intent.rooms)) refuse('Invalid restore rooms');
    let previousRoom = null;
    for (const room of intent.rooms) {
        exact(room, ['roomId', 'roomName', 'restored', 'skipped']);
        text(room.roomId);
        if (previousRoom !== null && previousRoom >= room.roomId) refuse('Unsorted restore rooms');
        previousRoom = room.roomId;
        if (room.roomName !== null) text(room.roomName);
        if (!Number.isSafeInteger(room.restored) || room.restored < 0 || !Array.isArray(room.skipped)) refuse('Invalid restore counts');
        let previousReason = null;
        for (const skip of room.skipped) {
            exact(skip, ['reason', 'count']);
            if (!RECOVERY_HISTORY_RESTORE_SKIP_REASONS.includes(skip.reason) || (previousReason !== null && previousReason >= skip.reason)) refuse('Invalid restore skip reason');
            previousReason = skip.reason;
            if (!Number.isSafeInteger(skip.count) || skip.count < 1) refuse('Invalid restore skip count');
        }
    }
}

export function projectHistoryRestore(restore, status) {
    if (restore === null) return null;
    const rooms = Object.freeze(restore.intent.rooms.map(room => Object.freeze({ ...room, skipped: Object.freeze(room.skipped.map(skip => Object.freeze({ ...skip }))) })));
    return Object.freeze({ state: restore.state, status: restore.state === 'complete' ? 'done' : status, outcome: restore.intent.outcome,
        restoredCount: rooms.reduce((total, room) => total + room.restored, 0),
        restoredRoomCount: rooms.filter(room => room.restored > 0).length,
        skippedCount: rooms.reduce((total, room) => total + room.skipped.reduce((sum, skip) => sum + skip.count, 0), 0), rooms });
}

function validate(raw) {
    exact(raw, fields);
    if (raw.version !== 1 || raw.kind !== 'recovery-attempt' || !setupStates.has(raw.state)) refuse('Invalid recovery attempt');
    text(raw.userId);
    if (!Number.isSafeInteger(raw.revision) || !Number.isSafeInteger(raw.ackedRevision)
        || raw.ackedRevision < 0 || raw.revision < raw.ackedRevision) refuse('Invalid recovery revision');
    if (!Array.isArray(raw.keys)) refuse('Invalid recovery custody');
    const keyIds = new Set();
    for (const key of raw.keys) {
        exact(key, ['keyId', 'recordId', 'opaqueExportKey']);
        text(key.keyId);
        if (keyIds.has(key.keyId)) refuse('Duplicate recovery custody identity');
        keyIds.add(key.keyId);
        text(key.opaqueExportKey);
        if (key.recordId !== null) text(key.recordId);
    }
    if (!Array.isArray(raw.registrationHistory)) refuse('Invalid recovery registration history');
    for (const registration of [...raw.registrationHistory, ...(raw.registration === null ? [] : [raw.registration])]) {
        exact(registration, ['start', 'request', 'digest', 'keyId', 'record']);
        exact(registration.start, ['clientRegistrationState', 'registrationSessionId', 'registrationResponse', 'opaqueServerPublicKey', 'opaqueCredentialIdentifier']);
        Object.values(registration.start).forEach(text);
        if (registration.request !== null) {
            exact(registration.request, ['serverProfileId', 'protocol', 'ciphersuite', 'mlsProtocolVersion', 'registrationSessionId', 'registrationUpload']);
            Object.values(registration.request).forEach(text);
            text(registration.digest);
            text(registration.keyId);
            if (!raw.keys.some(key => key.keyId === registration.keyId)) refuse('Pending recovery key is missing');
        } else if (registration.digest !== null || registration.keyId !== null || registration.record !== null) refuse('Invalid unfinished registration');
        if (registration.record !== null) {
            exact(registration.record, RECOVERY_RECORD_FIELDS);
            text(registration.record.recordId);
            try { normalizeRecord(registration.record); }
            catch (cause) {
                const refusal = new ValidationRefusal('record_invalid', 'Invalid recovery registration receipt');
                refusal.cause = cause;
                throw refusal;
            }
            if (registration.record.opaqueCredentialIdentifier !== registration.start.opaqueCredentialIdentifier) refuse('Recovery receipt identity mismatch');
        }
    }
    if (raw.pendingUpload !== null) {
        exact(raw.pendingUpload, ['request', 'revision', 'digest']);
        const upload = raw.pendingUpload;
        exact(upload.request, ['serverProfileId', 'protocol', 'ciphersuite', 'mlsProtocolVersion', 'recordId', 'recoveryGeneration', 'recoveryMode', 'backupCiphertext', 'ciphertextSha256', 'backupNonce', 'aadSha256', 'signedByDeviceId', 'backupSignature']);
        for (const [name, value] of Object.entries(upload.request)) {
            if (name === 'recoveryGeneration') {
                if (!Number.isSafeInteger(value) || value < 1) refuse('Invalid recovery generation');
            } else text(value);
        }
        text(upload.digest);
        if (!Number.isSafeInteger(upload.revision) || upload.revision < raw.ackedRevision || upload.revision > raw.revision) refuse('Invalid pending recovery revision');
    }
    if (['pending-finish', 'unknown'].includes(raw.state) && !raw.registration?.request) refuse('Finish requires a durable request');
    if (raw.state === 'uploading' && (raw.pendingUpload === null
        || !raw.keys.some(key => key.recordId === raw.pendingUpload.request.recordId))) refuse('Upload requires durable bytes and custody');
    if (['pending-finish', 'unknown'].includes(raw.state)
        && (raw.registration.record !== null || raw.keys.find(key => key.keyId === raw.registration.keyId).recordId !== null)) refuse('Unconfirmed Finish cannot hold active custody');
    if (raw.state === 'custody' && (!raw.registration?.record
        || !raw.keys.some(key => key.keyId === raw.registration.keyId && key.recordId === raw.registration.record.recordId))) refuse('Confirmed registration requires matching custody');
    if (raw.state === 'usable' && (raw.pendingUpload !== null || !raw.keys.some(key => key.recordId !== null))) refuse('Usable recovery requires acknowledged custody');
    if (raw.restore !== null) validateRestore(raw.restore);
    return raw;
}

const attemptKind = defineRecordKind({ store: 'encryptedRecoveryRecords', kind: 'recovery-attempt', version: 1, validate });

export function readRecoveryAttempt(raw) {
    const result = readRecord(attemptKind, raw);
    if (result.status === 'refused') throw result.refusal;
    return result.record;
}

export function createRecoveryAttempt(userId) {
    return readRecoveryAttempt({ version: 1, kind: 'recovery-attempt', userId, state: 'key-shown', revision: 0,
        ackedRevision: 0, registration: null, registrationHistory: [], pendingUpload: null, restore: null, keys: [] });
}

export function projectRecoveryAttempt(record, handles) {
    const { keys, registration, registrationHistory: _registrationHistory, ...publicRecord } = record;
    return { ...publicRecord, registration: registration === null ? null : { ...registration,
        recoveryKeyHandle: registration.keyId === null ? null : handles.get(registration.keyId),
        exportKeyLength: keys.find(key => key.keyId === registration.keyId)?.opaqueExportKey.length ?? null } };
}

export class RecoveryAttemptJournal {
    constructor(manager) {
        this.manager = manager;
        this.record = null;
        this.tail = Promise.resolve();
        this.operations = new Set();
        this.setupOwner = null;
        this.restoreOwner = null;
        this.setupStartedAt = null;
    }

    async read(owner, { allowUnavailable = false } = {}) {
        const record = await owner.worker.readRecoveryAttempt({ userId: owner.userId });
        this.manager._assertRecoveryLease(owner, 'journal read');
        this.record = record;
        if (record.status === 'custody-unavailable' && !allowUnavailable) {
            this.manager._emitStateChanged();
            throw record;
        }
        return record;
    }

    async transition(owner, transition, value = null) {
        const record = await owner.worker.transitionRecoveryAttempt({ userId: owner.userId, transition, value });
        this.manager._assertRecoveryLease(owner, 'journal transition');
        this.record = record;
        this.manager._emitStateChanged();
        return record;
    }

    enqueue(owner, operation) {
        const result = this.tail.then(async () => {
            this.manager._assertRecoveryLease(owner, 'journal operation admission');
            return await operation();
        });
        this.tail = result.catch(() => {});
        this.operations.add(result);
        result.then(() => this.operations.delete(result), () => this.operations.delete(result));
        return result;
    }

    getActivity() {
        const record = this.record;
        return {
            setupInProgress: record != null && record.status !== 'custody-unavailable'
                && record.registration != null && record.state !== 'usable',
            restoreInProgress: this.restoreOwner !== null,
            setupStartedAt: this.setupStartedAt
        };
    }

    captureSetupOwner() {
        return this.setupOwner;
    }

    ownsSetup(owner) {
        return this.setupOwner === owner;
    }

    ownsRestore(owner) {
        return this.restoreOwner === owner;
    }

    canBeginSetup() {
        return this.setupOwner === null && this.record?.status !== 'custody-unavailable';
    }

    canBeginRestore() {
        return this.restoreOwner === null;
    }

    beginSetup(owner) {
        if (!this.canBeginSetup()) throw new Error('Recovery setup is unavailable or already running');
        this.setupOwner = owner;
        this.setupStartedAt = new Date().toISOString();
    }

    finishSetup(owner) {
        if (this.setupOwner === owner) this.setupOwner = null;
    }

    beginRestore(owner) {
        if (this.restoreOwner !== null) throw new Error('Recovery restore is already running');
        this.restoreOwner = owner;
    }

    finishRestore(owner) {
        if (this.restoreOwner === owner) this.restoreOwner = null;
    }

    async retire() {
        this.setupOwner = null;
        this.restoreOwner = null;
        await Promise.allSettled([...this.operations]);
    }
}

import { staleLeaseRejection } from './conversationCrypto/staleSessionLease.js';
import { RECOVERY_ED25519_SIGNATURE_BYTES, RECOVERY_HISTORY_MAX_BATCH_ROWS, RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES, RECOVERY_HISTORY_MAX_BATCH_CIPHERTEXT_BYTES, RECOVERY_HISTORY_MAX_COVERAGE_IDS, RECOVERY_HISTORY_MAX_PAGE_ROWS } from '../../shared/e2eeRecoveryBinaryContract.mjs';
import { buildRecoveryHistoryUploadSignaturePayload, buildRecoveryHistoryPageSignaturePayload, buildRecoveryHistorySettlementSignaturePayload, encodeBase64UrlJson, validateBoundedBase64Url, normalizeRecoveryHistoryUploadResult, normalizeRecoveryHistoryCoverage, normalizeRecoveryHistoryPage, normalizeRecoveryHistoryRestoreSettled } from './recoveryContracts.js';
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

const ROOM_HISTORY_IMPORTED_EVENT = 'client-v2-room-history-imported';

function historyResumePoint(cursor, lowestEventId) {
    if (cursor === null || lowestEventId <= 1) return null;
    return Math.min(cursor, lowestEventId - 1);
}

export class RecoveryHistoryBackup {
    constructor(manager) { this.manager = manager; this._restoreObservers = new Set(); this._reset(); }
    _reset() {
        this._owner = null; this._unsubscribe = null; this._drain = null;
        this._dirtyRooms = new Map(); this._fullPending = false; this._cursors = new Map();
        this._recordId = null; this._storedCount = null; this._lastAcknowledgedAt = null; this._status = 'no-custody'; this._restoreStatus = 'waiting';
    }
    admit(owner) {
        if (owner.worker === null) return;
        if (this._owner !== owner) {
            this._unsubscribe?.(); this._reset(); this._owner = owner;
            this._unsubscribe = this.manager.getConversationCryptoManager().subscribeDurableApplications(({ roomId, eventId }) => this.wake(roomId, eventId));
        }
        if (['paused', 'failed', 'no-custody'].includes(this._restoreStatus)) this._restoreStatus = 'waiting';
        this._fullPending = true; this._cursors.clear();
        return this._run(owner);
    }
    reconcileDirty(owner) {
        if (owner.worker === null) return;
        if (this._owner !== owner) return this.admit(owner);
        return this._run(owner);
    }
    backupAcknowledged(owner, recordId) {
        const priorOwner = this._owner === owner ? 'current' : this._owner === null ? 'none' : 'stale';
        const admission = priorOwner !== 'current' ? 'admitted' : this._recordId === recordId ? 'same-record' : 'full-pass';
        this.manager.logger.client.debug('[RecoveryHistoryBackup] backup acknowledged', { priorOwner, admission });
        if (admission === 'admitted') return this.admit(owner);
        if (admission === 'same-record') return null;
        this._fullPending = true;
        return this._run(owner);
    }
    wake(roomId, eventId) {
        if (this._owner === null || !this.manager._isRecoveryLeaseCurrent(this._owner)) return;
        this._dirtyRooms.set(roomId, Math.min(this._dirtyRooms.get(roomId) ?? eventId, eventId));
        if (this._status === 'no-custody' && !this.manager._metadata?.records.some(record => record.state === 'active')) return;
        this.manager._scheduleEventDrivenBackupFlush();
    }
    _run(owner) {
        if (this._drain !== null) return this._drain;
        const drain = this._drainWork(owner).finally(() => { if (this._drain === drain) this._drain = null; });
        this._drain = drain;
        return drain;
    }
    _markRoomDirty(roomId, afterEventId) {
        const next = (afterEventId ?? 0) + 1;
        this._dirtyRooms.set(roomId, Math.min(this._dirtyRooms.get(roomId) ?? next, next));
    }
    _setStatus(status) {
        if (this._status !== status) { this._status = status; this.manager._emitStateChanged(); }
    }
    _setRestoreStatus(status) {
        if (this._restoreStatus !== status) { this._restoreStatus = status; this.manager._emitStateChanged(); }
    }
    restoreStatus() { return this._restoreStatus; }
    _restoreOwed() {
        const restore = this.manager._journal.record?.restore;
        return restore != null && restore.state !== 'complete' && !['no-custody', 'failed'].includes(this._restoreStatus);
    }
    _settlementOwed() {
        const restore = this.manager._journal.record?.restore;
        if (restore?.state !== 'complete') return null;
        const deviceId = this.manager._recoveryScope().deviceId;
        return this.manager._metadata?.historyRestores.find(entry => entry.deviceId === deviceId && entry.recordId === restore.intent.recordId) ?? null;
    }
    async _settleRestore(owner) {
        const manager = this.manager;
        const owed = this._settlementOwed();
        if (owed === null) return;
        const scope = manager._recoveryScope();
        const signed = await owner.worker.signDevicePayload({ deviceId: scope.deviceId, payload: encodeBase64UrlJson(buildRecoveryHistorySettlementSignaturePayload({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: owed.recordId, requestingDeviceId: owed.deviceId })) });
        manager._assertRecoveryLease(owner, 'history restore settlement signed');
        const data = await manager._request('e2eeSettleRecoveryHistoryRestore', { ...manager._baseContract(scope), recordId: owed.recordId, requestingDeviceId: owed.deviceId, settlementSignature: validateBoundedBase64Url(signed.signature, 'settlementSignature', { minBytes: RECOVERY_ED25519_SIGNATURE_BYTES, maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES }) }, 'e2eeRecoveryHistoryRestoreSettled');
        manager._assertRecoveryLease(owner, 'history restore settled');
        normalizeRecoveryHistoryRestoreSettled(data, { serverProfileId: owner.serverProfileId, recordId: owed.recordId, requestingDeviceId: owed.deviceId });
        await manager.refreshMetadata();
        manager._assertRecoveryLease(owner, 'history restore settled metadata');
    }
    async _discoverCustody(owner) {
        const manager = this.manager;
        return await manager._journal.enqueue(owner, async () => {
            for (const record of manager._metadata?.records ?? []) {
                if (record.state !== 'active') continue;
                const key = await owner.worker.hasRecoveryKey({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: record.recordId });
                manager._assertRecoveryLease(owner, 'history custody');
                if (key.available) return { recordId: record.recordId, recoveryKeyHandle: key.recoveryKeyHandle };
            }
            manager._assertRecoveryLease(owner, 'history custody discovery');
            return null;
        });
    }
    async _drainWork(owner) {
        const manager = this.manager;
        let refreshed = false;
        try {
            while (this._restoreOwed() || this._fullPending || this._dirtyRooms.size > 0) {
                let roomId = null, afterEventId = null, full = false;
                let phase = 'restore';
                try {
                    if (this._restoreOwed()) {
                        const restored = await this._restoreHistory(owner);
                        manager._assertRecoveryLease(owner, 'history restored');
                        if (restored === 'no-custody' && !this._fullPending && this._dirtyRooms.size === 0) break;
                    }
                    await this._settleRestore(owner);
                    manager._assertRecoveryLease(owner, 'history restore settlement');
                    phase = 'upload';
                    const custody = await this._discoverCustody(owner);
                    manager._assertRecoveryLease(owner, 'history discovered');
                    if (custody === null) { this._setStatus('no-custody'); break; }
                    if (this._recordId !== custody.recordId) {
                        this._cursors.clear(); this._storedCount = null; this._lastAcknowledgedAt = null; this._recordId = custody.recordId; this._fullPending = true;
                    }
                    this._setStatus('reconciling');
                    full = this._fullPending; this._fullPending = false;
                    const rooms = full ? (await manager.getConversationCryptoManager().listLocalHistoryRooms()).map(id => [id, this._dirtyRooms.get(id) ?? Number.MAX_SAFE_INTEGER]) : [...this._dirtyRooms];
                    manager._assertRecoveryLease(owner, 'history rooms');
                    manager.logger.client.debug('[RecoveryHistoryBackup] history pass started', { full, roomCount: rooms.length });
                    let outcome = 'ok';
                    for (const [id, lowest] of rooms) {
                        roomId = id; this._dirtyRooms.delete(id);
                        afterEventId = historyResumePoint(this._cursors.get(id) ?? null, lowest);
                        do {
                            const result = await this._reconcileRoomPage(owner, custody, id, afterEventId);
                            manager._assertRecoveryLease(owner, 'history page complete');
                            outcome = result.outcome;
                            if (outcome === 'ok') afterEventId = result.nextAfterEventId;
                        } while (outcome === 'ok' && afterEventId !== null);
                        if (outcome !== 'ok') { this._markRoomDirty(id, afterEventId); break; }
                    }
                    if (outcome === 'record-inactive' && !refreshed) {
                        await manager.refreshMetadata(); manager._assertRecoveryLease(owner, 'history refresh');
                        this._recordId = null; this._cursors.clear(); this._storedCount = null; this._lastAcknowledgedAt = null; this._fullPending = true;
                        this._setStatus('no-custody'); refreshed = true; continue;
                    }
                    if (outcome !== 'ok') {
                        if (full || outcome === 'record-inactive') this._fullPending = true;
                        if (outcome === 'record-inactive') this._setStatus('no-custody');
                        break;
                    }
                    this._setStatus('idle');
                } catch (error) {
                    if (!manager._isRecoveryLeaseCurrent(owner)) throw error;
                    manager.logger.client.debug('[RecoveryHistoryBackup] history pass stopped', { phase, code: error?.code ?? null });
                    if (full) this._fullPending = true;
                    if (phase === 'restore') {
                        if (isExpectedPreconditionError(error) || staleLeaseRejection(error) !== null) {
                            this._setRestoreStatus('paused'); manager._scheduleEventDrivenBackupFlush(); return;
                        }
                        this._setRestoreStatus('failed'); throw error;
                    }
                    if (roomId !== null) this._markRoomDirty(roomId, afterEventId);
                    if (isExpectedPreconditionError(error)) {
                        this._setStatus('paused'); manager._scheduleEventDrivenBackupFlush(); return;
                    }
                    this._setStatus('failed'); throw error;
                }
            }
        } finally {
            if (manager._isRecoveryLeaseCurrent(owner)) {
                manager.logger.client.debug('[RecoveryHistoryBackup] history drain settled', { status: this._status, storedCount: this._storedCount, fullPending: this._fullPending });
                manager._emitStateChanged();
            }
        }
    }
    async _reconcileRoomPage(owner, custody, roomId, afterEventId) {
        const manager = this.manager;
        return await manager._journal.enqueue(owner, async () => {
            const key = await owner.worker.hasRecoveryKey({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: custody.recordId });
            manager._assertRecoveryLease(owner, 'history page custody');
            if (!key.available) { this._fullPending = true; this._setStatus('no-custody'); return { outcome: 'no-custody', nextAfterEventId: null }; }
            const page = await manager.getConversationCryptoManager().exportDecryptedApplicationEventRecordPage({ roomId, startEventId: null, endEventId: null, afterEventId, limit: RECOVERY_HISTORY_MAX_COVERAGE_IDS });
            manager._assertRecoveryLease(owner, 'history export');
            const candidates = page.records.filter(record => record.event.recipientDeviceId === null);
            const scope = manager._recoveryScope();
            if (candidates.length) {
                const eventIds = candidates.map(record => record.event.eventId);
                const response = await manager._request('e2eeGetRecoveryHistoryCoverage', { ...manager._baseContract(scope), recordId: custody.recordId, roomId, eventIds }, 'e2eeRecoveryHistoryCoverage');
                manager._assertRecoveryLease(owner, 'history coverage');
                const coverage = normalizeRecoveryHistoryCoverage(response, { serverProfileId: owner.serverProfileId, recordId: custody.recordId, roomId });
                if (coverage.outcome === 'record-inactive') return { outcome: coverage.outcome, nextAfterEventId: null };
                this._storedCount = coverage.recordStoredCount;
                const missing = candidates.filter(record => !coverage.storedEventIds.includes(record.event.eventId) && !coverage.unavailableEventIds.includes(record.event.eventId));
                if (missing.length) {
                    const encrypted = await owner.worker.encryptRecoveryHistoryRecords({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: custody.recordId, recoveryKeyHandle: key.recoveryKeyHandle, roomId, records: missing.map(record => ({ eventId: record.event.eventId, record })) });
                    manager._assertRecoveryLease(owner, 'history encrypted');
                    let chunk = [], bytes = 0;
                    const upload = async () => {
                        const current = manager._recoveryScope();
                        const signed = await owner.worker.signDevicePayload({ deviceId: current.deviceId, payload: encodeBase64UrlJson(buildRecoveryHistoryUploadSignaturePayload({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: custody.recordId, roomId, rows: chunk })) });
                        manager._assertRecoveryLease(owner, 'history signed');
                        const result = await manager._request('e2eeUploadRecoveryHistoryRecords', { ...manager._baseContract(current), recordId: custody.recordId, roomId, signedByDeviceId: current.deviceId, records: chunk, uploadSignature: validateBoundedBase64Url(signed.signature, 'uploadSignature', { minBytes: RECOVERY_ED25519_SIGNATURE_BYTES, maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES }) }, 'e2eeRecoveryHistoryRecordsUploaded');
                        manager._assertRecoveryLease(owner, 'history uploaded');
                        const normalized = normalizeRecoveryHistoryUploadResult(result, { serverProfileId: owner.serverProfileId, recordId: custody.recordId, roomId, eventIds: chunk.map(row => row.eventId) });
                        this._storedCount = normalized.recordStoredCount;
                        if (normalized.outcome === 'record-inactive') return normalized.outcome;
                        this._lastAcknowledgedAt = new Date().toISOString();
                        if (normalized.results.some(row => row.status === 'quota')) { this._setStatus('quota-full'); return 'quota-full'; }
                        return 'ok';
                    };
                    for (const row of encrypted.rows) {
                        const size = Math.floor(row.ciphertext.length * 3 / 4);
                        if (size > RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES) throw new Error('Recovery history ciphertext exceeds limit');
                        if (chunk.length && (chunk.length >= RECOVERY_HISTORY_MAX_BATCH_ROWS || bytes + size > RECOVERY_HISTORY_MAX_BATCH_CIPHERTEXT_BYTES)) {
                            const outcome = await upload(); manager._assertRecoveryLease(owner, 'history batch');
                            if (outcome !== 'ok') return { outcome, nextAfterEventId: null };
                            chunk = []; bytes = 0;
                        }
                        chunk.push(row); bytes += size;
                    }
                    if (chunk.length) { const outcome = await upload(); manager._assertRecoveryLease(owner, 'history batch complete'); if (outcome !== 'ok') return { outcome, nextAfterEventId: null }; }
                }
            }
            const cursor = page.nextAfterEventId ?? page.records.at(-1)?.event.eventId;
            if (cursor !== undefined) this._cursors.set(roomId, cursor);
            return { outcome: 'ok', nextAfterEventId: page.nextAfterEventId };
        });
    }
    async readHistoryPage({ owner, afterEventId }) {
        const manager = this.manager;
        const custody = await this._discoverCustody(owner);
        manager._assertRecoveryLease(owner, 'history read custody');
        if (custody === null) return { outcome: 'no-custody', recordId: null, records: [], skippedRooms: [], skippedRecords: [], nextAfterEventId: null };
        return await manager._journal.enqueue(owner, () => this._readPage(owner, custody, afterEventId));
    }
    async _readPage(owner, custody, afterEventId) {
        const manager = this.manager;
        const scope = manager._recoveryScope();
        const signed = await owner.worker.signDevicePayload({ deviceId: scope.deviceId, payload: encodeBase64UrlJson(buildRecoveryHistoryPageSignaturePayload({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: custody.recordId, requestingDeviceId: scope.deviceId, afterEventId, limit: RECOVERY_HISTORY_MAX_PAGE_ROWS })) });
        manager._assertRecoveryLease(owner, 'history page signed');
        const data = await manager._request('e2eeGetRecoveryHistoryPage', { ...manager._baseContract(scope), recordId: custody.recordId, requestingDeviceId: scope.deviceId, afterEventId, limit: RECOVERY_HISTORY_MAX_PAGE_ROWS, pageSignature: validateBoundedBase64Url(signed.signature, 'pageSignature', { minBytes: RECOVERY_ED25519_SIGNATURE_BYTES, maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES }) }, 'e2eeRecoveryHistoryPage');
        manager._assertRecoveryLease(owner, 'history read page');
        const page = normalizeRecoveryHistoryPage(data, { serverProfileId: owner.serverProfileId, recordId: custody.recordId });
        if (page.outcome === 'record-inactive') return { outcome: page.outcome, recordId: custody.recordId, records: [], skippedRooms: [], skippedRecords: [], nextAfterEventId: null };
        const records = [], skippedRecords = [];
        for (const row of page.records) {
            let decrypted;
            try {
                const { eventId, nonce, ciphertext, ciphertextSha256 } = row;
                decrypted = await owner.worker.decryptRecoveryHistoryRecords({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId: custody.recordId, recoveryKeyHandle: custody.recoveryKeyHandle, roomId: row.roomId, rows: [{ eventId, nonce, ciphertext, ciphertextSha256 }] });
            } catch (error) {
                manager._assertRecoveryLease(owner, 'history decrypt refusal', error);
                if (error?.code !== 'recovery_history_decrypt_failed') throw error;
                skippedRecords.push({ roomId: row.roomId, eventId: row.eventId, reason: 'unreadable' });
                continue;
            }
            manager._assertRecoveryLease(owner, 'history decrypted');
            const entry = decrypted.records[0];
            if (decrypted.records.length !== 1 || entry.eventId !== row.eventId || entry.record.roomId !== row.roomId || entry.record.event.eventId !== row.eventId || entry.record.event.recipientDeviceId !== null || entry.record.event.serverProfileId !== owner.serverProfileId) {
                skippedRecords.push({ roomId: row.roomId, eventId: row.eventId, reason: 'mismatch' });
            } else records.push({ roomId: row.roomId, record: entry.record });
        }
        return { outcome: page.outcome, recordId: custody.recordId, records, skippedRooms: page.skippedRooms, skippedRecords, nextAfterEventId: page.nextAfterEventId };
    }
    observeRestoreCompletion(owner, recordId) {
        let resolve;
        const completion = new Promise(done => { resolve = done; });
        const observer = { owner, recordId, resolve };
        this._restoreObservers.add(observer);
        return { completion, dispose: () => this._restoreObservers.delete(observer) };
    }
    async _restoreHistory(owner) {
        const manager = this.manager;
        const recordId = manager._journal.record.restore.intent.recordId;
        while (this._restoreOwed()) {
            this._setRestoreStatus('restoring');
            const outcome = await manager._journal.enqueue(owner, () => this._restorePage(owner, manager._journal.record.restore));
            manager._assertRecoveryLease(owner, 'history restored page');
            if (outcome === 'no-custody') { this._setRestoreStatus('no-custody'); return outcome; }
        }
        if (manager._journal.record.restore.state === 'complete' && manager._journal.record.restore.intent.recordId === recordId) {
            for (const observer of this._restoreObservers) {
                if (observer.owner !== owner || observer.recordId !== recordId) continue;
                this._restoreObservers.delete(observer);
                observer.resolve();
            }
        }
        return 'complete';
    }
    async _restorePage(owner, restore) {
        const manager = this.manager;
        const { recordId } = restore.intent;
        const key = await owner.worker.hasRecoveryKey({ serverProfileId: owner.serverProfileId, userId: owner.userId, recordId });
        manager._assertRecoveryLease(owner, 'restore history custody');
        if (!key.available) return 'no-custody';
        const page = await this._readPage(owner, { recordId, recoveryKeyHandle: key.recoveryKeyHandle }, restore.intent.afterEventId);
        manager._assertRecoveryLease(owner, 'restore history page');
        if (page.outcome === 'record-inactive') {
            await manager._journal.transition(owner, 'restore', { state: 'complete', intent: { ...restore.intent, afterEventId: null, outcome: 'record-inactive' } });
            manager._assertRecoveryLease(owner, 'restore history inactive');
            return 'complete';
        }
        const rooms = new Map(restore.intent.rooms.map(room => [room.roomId, { ...room, skipped: room.skipped.map(skip => ({ ...skip })) }]));
        const roomFor = (roomId, roomName = null) => {
            if (!rooms.has(roomId)) rooms.set(roomId, { roomId, roomName, restored: 0, skipped: [] });
            const room = rooms.get(roomId);
            if (roomName !== null) room.roomName = roomName;
            return room;
        };
        const warnings = new Map();
        const skipRecord = (roomId, reason, count, roomName = null) => {
            const room = roomFor(roomId, roomName);
            const skip = room.skipped.find(entry => entry.reason === reason);
            if (skip) skip.count += count;
            else room.skipped.push({ reason, count });
            if (['unreadable', 'mismatch', 'import-failed'].includes(reason)) {
                if (!warnings.has(roomId)) warnings.set(roomId, new Map());
                const reasons = warnings.get(roomId);
                reasons.set(reason, (reasons.get(reason) ?? 0) + count);
            }
        };
        for (const skip of page.skippedRooms) skipRecord(skip.roomId, skip.reason, skip.count, skip.roomName);
        for (const skip of page.skippedRecords) skipRecord(skip.roomId, skip.reason, 1);
        const groups = new Map();
        for (const entry of page.records) {
            if (!groups.has(entry.roomId)) groups.set(entry.roomId, []);
            groups.get(entry.roomId).push(entry.record);
        }
        const importedAt = new Date().toISOString();
        for (const [roomId, records] of groups) {
            const room = roomFor(roomId);
            let restored = 0;
            for (const record of records) {
                try {
                    const imported = await manager.getConversationCryptoManager().importDecryptedApplicationEventRecords({ roomId, records: [record], provenance: { source: 'recovery-history-backup', recordId, roomId, importedAt } });
                    manager._assertRecoveryLease(owner, 'restore history import');
                    room.restored += imported.eventIds.length;
                    restored += imported.eventIds.length;
                } catch (error) {
                    if (!manager._isRecoveryLeaseCurrent(owner) || staleLeaseRejection(error) !== null) throw error;
                    skipRecord(roomId, 'import-failed', 1);
                }
            }
            if (restored > 0) manager.dispatchGlobalEvent(manager.createCustomEvent(ROOM_HISTORY_IMPORTED_EVENT, { detail: { roomId } }));
        }
        for (const [roomId, reasons] of warnings) {
            for (const [reason, count] of reasons) manager.logger.client.warn('[RecoveryHistoryBackup] Saved history records were not restored', { roomId, reason, count });
        }
        const done = page.nextAfterEventId === null;
        const sortedRooms = [...rooms.values()].sort((a, b) => a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0);
        for (const room of sortedRooms) room.skipped.sort((a, b) => a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0);
        await manager._journal.transition(owner, 'restore', { state: done ? 'complete' : 'active', intent: { recordId, afterEventId: page.nextAfterEventId, rooms: sortedRooms, outcome: done ? 'complete' : null } });
        manager._assertRecoveryLease(owner, 'restore history progress');
        return done ? 'complete' : 'more';
    }
    snapshot() { return Object.freeze({ recordId: this._recordId, storedCount: this._storedCount, status: this._status, lastAcknowledgedAt: this._lastAcknowledgedAt }); }
    retire() { this._unsubscribe?.(); this._reset(); }
}

import { MESSAGE_HIDE_EVENT_TYPE } from '../../../shared/e2eeDeliveryContract.mjs';
import { readConversationCacheEntries, availableConversationCacheRecord } from './conversationCacheEntries.js';
import { outboxPhase, reduceOutbox } from './outboxRoomOwner.js';
import { readAvailableOutboxRecords, readSenderOutboxRecord, requireLegacyApplicationClock } from './senderOutboxMigration.js';
import { SENDER_OUTBOX_KIND, assertOutboxRecord, outboxIdentity, outboxKey, outboxOrderKey, outboxRecordKey, outboxKeyPrefix, migrateSenderOutbox, splitAcceptedOutbox, chunkOutboxBytes, reclaimOrphanOutboxChunks, outboxChunkKey, outboxChunkKeys } from './senderOutboxMigration.js';
import {
    APPLICATION_EVENT_KIND,
    DECRYPTED_EVENT_CACHE_KIND,
    DECRYPTED_EVENT_CACHE_SCHEMA_VERSION,
    DECRYPTED_PROTOCOL_CONTROL_CACHE_KIND,
    DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION,
    assertExactObjectFields,
    requireArray,
    requirePlainObject,
    requireSafeInteger,
    requireString
} from './contracts.js';
import {
    canonicalizeDecryptedProfileCacheEvent,
    projectDecryptedProfileCacheEvent,
    normalizeKeyChangeNoticePayload,
    normalizeStoredEvent
} from './normalizers.js';
import {
    applyMutationEnvelopeToMessage,
    mutationIndexKey,
    mutationTargetEventId,
    requirePollOptionTexts
} from './messageDto.js';
import { inspectChatDtoStructure } from '../../../shared/chatDtoContract.mjs';
import { unavailableSenderCode } from './errors.js';

export const APPLICATION_EXPORT_PAGE_MAX_RECORDS = 1000;
const OUTBOX_DEVICE_ADOPTION_KIND = 'sender-outbox-device-adoption';
const DECRYPTED_EVENT_CACHE_EVENT_FIELDS = Object.freeze([
    'eventId',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'eventKind',
    'visibleEventType',
    'visibleTargetEventId',
    'visibleTargetAttachmentId',
    'retractedAt',
    'retractedBy',
    'senderUserId',
    'senderDeviceId',
    'recipientDeviceId',
    'clientEventId',
    'mlsMessage',
    'authenticatedData',
    'roomAdmissionAuthorization',
    'ownerRoleTransitionSignature',
    'ownerRoleTransitionSignerCertificateChain',
    'replayPreparedContext',
    'createdAt'
]);

function sameClaimEnvelope(claimed, stored) {
    return claimed !== undefined && DECRYPTED_EVENT_CACHE_EVENT_FIELDS
        .every((field) => field === 'replayPreparedContext' || JSON.stringify(claimed[field]) === JSON.stringify(stored[field]));
}

function matchesSenderCustody(check) {
    try {
        check();
        return true;
    } catch (error) {
        if (error?.code === 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED') return false;
        throw error;
    }
}

function createDeferredClaim() {
    let resolveClaim;
    let rejectClaim;
    const promise = new Promise((resolve, reject) => {
        resolveClaim = resolve;
        rejectClaim = reject;
    });
    promise.catch(() => {});
    return { promise, resolve: resolveClaim, reject: rejectClaim };
}

export class DecryptedEventCache {
    constructor({
        logger,
        getIdentity,
        rememberEvent,
        recordRejectedApplicationStructure,
        currentUser,
        applicationToConversationEnvelope
    } = {}) {
        if (typeof getIdentity !== 'function') {
            throw new Error('[DecryptedEventCache] getIdentity is required');
        }
        if (typeof rememberEvent !== 'function') {
            throw new Error('[DecryptedEventCache] rememberEvent is required');
        }
        if (typeof currentUser !== 'function') {
            throw new Error('[DecryptedEventCache] currentUser is required');
        }
        if (typeof applicationToConversationEnvelope !== 'function') {
            throw new Error('[DecryptedEventCache] applicationToConversationEnvelope is required');
        }
        if (!logger?.client) throw new Error('[DecryptedEventCache] logger.client is required');
        this.logger = logger;
        this._getIdentity = getIdentity;
        this._rememberEvent = rememberEvent;
        this._currentUser = currentUser;
        this._recordRejectedApplicationStructure = typeof recordRejectedApplicationStructure === 'function'
            ? recordRejectedApplicationStructure
            : () => {};
        this._applicationToConversationEnvelope = applicationToConversationEnvelope;
        this._decryptedEventsById = new Map();
        this._mutationApplicationsByTarget = new Map();
        this._decryptedProtocolControlEventsById = new Map();
        this._decryptPromisesByEventId = new Map();
        this._decryptClaimEvents = new WeakMap();
        this._applicationWriteDispositions = new WeakMap();
        this._outboxMigration = null;
        this._outboxStepsByRoom = new Map();

    }

    snapshot() {
        return Object.freeze({
            decryptedEventCount: this._decryptedEventsById.size,
            mutationTargetCount: this._mutationApplicationsByTarget.size,
            decryptedProtocolControlEventCount: this._decryptedProtocolControlEventsById.size,
            pendingDecryptCount: this._decryptPromisesByEventId.size
        });
    }

    clear() {
        this._decryptedEventsById.clear();
        this._mutationApplicationsByTarget.clear();
        this._decryptedProtocolControlEventsById.clear();
        // In-flight claims retain raw ownership until settlement. The manager
        // lease invalidates their effects; dropping claims would allow overlap.
    }

    retireRoomStateForRuntimeReset({ roomId }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        for (const cache of [this._decryptedEventsById, this._decryptedProtocolControlEventsById]) {
            for (const [eventId, application] of cache) {
                if (application.event.roomId === normalizedRoomId) {
                    cache.delete(eventId);
                }
            }
        }
        for (const [key, applications] of this._mutationApplicationsByTarget) {
            if (applications.values().next().value?.event.roomId === normalizedRoomId) {
                this._mutationApplicationsByTarget.delete(key);
            }
        }
    }

    getApplication(eventId) {
        return this._decryptedEventsById.get(String(eventId)) || null;
    }

    _outboxIdentity(roomId, clientEventId) {
        const { scope } = this._getIdentity();
        return outboxIdentity(scope, requireString(roomId, 'roomId'), requireString(clientEventId, 'clientEventId'));
    }

    async _migrateOutbox(context) {
        const { scope } = this._getIdentity();
        const binding = JSON.stringify({ serverProfileId: scope.serverProfileId, userId: scope.userId, deviceId: scope.deviceId });
        context.assertCurrent('before outbox migration owner');
        if (this._outboxMigration === null || this._outboxMigration.worker !== context.worker || this._outboxMigration.binding !== binding) {
            const migration = { worker: context.worker, binding, promise: null };
            migration.promise = migrateSenderOutbox(scope, context, this._cacheRecordToApplication.bind(this)).then(async marker => {
                await this._initializeOutboxOrder(context);
                await splitAcceptedOutbox(scope, context);
                await chunkOutboxBytes(scope, context);
                await this._adoptRetiredDeviceOutbox(scope, context);
                await reclaimOrphanOutboxChunks(scope, context);
                return marker;
            }).catch(error => {
                if (this._outboxMigration === migration) this._outboxMigration = null;
                throw error;
            });
            this._outboxMigration = migration;
        }
        const result = await this._outboxMigration.promise;
        context.assertCurrent('after outbox migration owner');
        return result;
    }

    async _readOutboxEntries(context, recordKeys) {
        if (recordKeys.length === 0) return [];
        const entries = await readConversationCacheEntries(context.worker, recordKeys);
        return await this._validateOutboxEntries(context, entries);
    }

    async _validateOutboxEntries(context, entries) {
        context.assertCurrent('after outbox read');
        const active = [];
        for (const { recordKey, record } of entries) {
            if (record === null) continue;
            const validation = readSenderOutboxRecord(record);
            if (validation.status === 'refused') {
                context.assertCurrent('before outbox refusal archive');
                await context.worker.setAsideEncryptedConversationCacheRecord({ recordKey, record, reason: validation.refusal.reason });
                continue;
            }
            if (recordKey !== outboxRecordKey(outboxIdentity(record, record.roomId, record.clientEventId), record.disposition)) throw new Error('Outbox record key mismatch');
            active.push(record);
        }
        return active;
    }

    async _adoptRetiredDeviceOutbox(scope, context) {
        const binding = { serverProfileId: scope.serverProfileId, userId: scope.userId };
        const markerKey = `${OUTBOX_DEVICE_ADOPTION_KIND}:${JSON.stringify(binding)}`;
        const [entry] = await readConversationCacheEntries(context.worker, [markerKey]);
        context.assertCurrent('after outbox device adoption destination read');
        const saved = availableConversationCacheRecord(entry);
        const destinations = [];
        if (saved !== null) {
            assertExactObjectFields(saved, ['kind', 'serverProfileId', 'userId', 'deviceId'], 'outbox device adoption destination');
            if (saved.kind !== OUTBOX_DEVICE_ADOPTION_KIND || saved.serverProfileId !== binding.serverProfileId || saved.userId !== binding.userId) {
                throw new Error('Outbox device adoption destination binding mismatch');
            }
            destinations.push({ ...binding, deviceId: requireString(saved.deviceId, 'outbox device adoption destination deviceId') });
        }
        if (saved?.deviceId !== scope.deviceId) destinations.push({ ...binding, deviceId: scope.deviceId });
        for (const destination of destinations) {
            const moved = await this._moveRetiredDeviceOutbox(destination, context, markerKey);
            if (!moved && destination.deviceId !== saved?.deviceId) continue;
            context.assertCurrent('before outbox device adoption completion');
            await context.worker.writeEncryptedConversationCacheRecords({ records: [{ recordKey: markerKey, record: null }] });
            context.assertCurrent('after outbox device adoption completion');
        }
    }

    async _moveRetiredDeviceOutbox(scope, context, markerKey) {
        const binding = { serverProfileId: scope.serverProfileId, userId: scope.userId };
        const current = outboxKeyPrefix('unsent', { ...binding, deviceId: scope.deviceId });
        const listed = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: outboxKeyPrefix('unsent', binding) });
        context.assertCurrent('after retired device outbox enumeration');
        const retired = await this._readOutboxEntries(context, listed.recordKeys.filter(key => !key.startsWith(current)));
        if (retired.length === 0) return false;
        const integrityFailure = () => Object.assign(new Error('Retired device outbox conflicts with saved operations; all records are kept'), { code: 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED' });
        const byKey = new Map(retired.map(record => [outboxKey(outboxIdentity(record, record.roomId, record.clientEventId)), record]));
        const parentOf = record => record.intent.parentClientEventId === null ? null
            : byKey.get(outboxKey(outboxIdentity(record, record.roomId, record.intent.parentClientEventId))) ?? null;
        const decisions = new Map(retired.map(record => [record, record.failure?.kind === 'unresolvable' ? 'verbatim'
            : record.prepared === null || this._preparedBytesProven(record) ? 'requeue' : 'hold']));
        const families = new Map();
        for (const record of retired) {
            if (record.disposition !== 'pending') throw integrityFailure();
            let root = record;
            const ancestors = new Set([record]);
            for (let parent = parentOf(root); parent !== null; parent = parentOf(root)) {
                if (ancestors.has(parent)) throw integrityFailure();
                ancestors.add(parent);
                if (record.intent.operationType === 'attachment.upload' && decisions.get(parent) !== 'requeue'
                    && decisions.get(record) === 'requeue') decisions.set(record, 'hold');
                root = parent;
            }
            if (!families.has(root)) families.set(root, []);
            families.get(root).push(record);
        }
        let requeued = 0;
        let held = 0;
        context.assertCurrent('before outbox device adoption destination write');
        await context.worker.writeEncryptedConversationCacheRecords({ records: [{ recordKey: markerKey,
            record: { kind: OUTBOX_DEVICE_ADOPTION_KIND, ...binding, deviceId: scope.deviceId } }] });
        context.assertCurrent('after outbox device adoption destination write');
        for (const family of families.values()) {
            const moves = [];
            for (const record of family) {
                const identity = outboxIdentity(scope, record.roomId, record.clientEventId);
                const existing = await readAvailableOutboxRecords(context, [outboxKey(identity), outboxRecordKey(identity, 'adopted')]);
                context.assertCurrent('after retired device outbox collision read');
                if (existing.length !== 2 || existing.some(entry => entry.record !== null)) throw integrityFailure();
                const next = { ...record, ...identity, revision: record.revision + 1 };
                const decision = decisions.get(record);
                if (decision === 'requeue') {
                    next.prepared = null;
                    next.provenUncommitted = [];
                    next.upload = null;
                    next.failure = ['refused', 'policy', 'awaiting'].includes(record.failure?.kind) ? record.failure : null;
                    if (record.intent.operationType === 'attachment.upload' && record.intent.payload.messageId === null
                        && record.intent.parentClientEventId !== null && parentOf(record) === null) {
                        const parentIdentity = outboxIdentity(record, record.roomId, record.intent.parentClientEventId);
                        const [parent] = await this._readOutboxEntries(context, [outboxRecordKey(parentIdentity, 'adopted')]);
                        if (parent !== undefined) {
                            if (parent.disposition !== 'adopted') throw integrityFailure();
                            const eventId = requireSafeInteger(parent.acceptedEvent.eventId, 'accepted attachment parent eventId', { min: 1 });
                            const messageId = String(eventId);
                            next.intent = { ...record.intent, visibleTargetEventId: eventId,
                                payload: { ...record.intent.payload, messageId,
                                    e2ee: { ...requirePlainObject(record.intent.payload.e2ee, 'attachment intent e2ee'), messageId } } };
                        }
                    }
                } else if (decision === 'hold') {
                    next.failure = { code: 'OUTBOX_SENDER_DEVICE_REPLACED', kind: 'unresolvable' };
                }
                next.phase = outboxPhase(next);
                assertOutboxRecord(next, identity);
                moves.push({ record, next, identity });
            }
            for (const { record, identity } of moves) {
                const keys = outboxChunkKeys(record);
                for (const [index, recordKey] of keys.entries()) {
                    const [saved] = await readAvailableOutboxRecords(context, [recordKey]);
                    context.assertCurrent('after retired device outbox chunk read');
                    if (!saved?.record) continue;
                    const nextKey = outboxChunkKey(identity, index);
                    const existing = await readAvailableOutboxRecords(context, [nextKey]);
                    context.assertCurrent('after retired device outbox chunk collision read');
                    if (existing.length !== 1 || existing[0].record !== null) throw integrityFailure();
                    context.assertCurrent('before retired device outbox chunk move');
                    await context.worker.writeEncryptedConversationCacheRecords({ records: [
                        { recordKey: nextKey, record: { kind: `${SENDER_OUTBOX_KIND}:bytes`, ...identity, chunkIndex: index, bytes: saved.record.bytes } },
                        { recordKey, record: null }
                    ] });
                    context.assertCurrent('after retired device outbox chunk move');
                }
            }
            context.assertCurrent('before retired device outbox family move');
            await context.worker.writeEncryptedConversationCacheRecords({ records: moves.flatMap(({ record, next, identity }) => [
                { recordKey: outboxKey(identity), record: next },
                { recordKey: outboxKey(outboxIdentity(record, record.roomId, record.clientEventId)), record: null }
            ]) });
            context.assertCurrent('after retired device outbox family move');
            requeued += family.filter(record => decisions.get(record) === 'requeue').length;
            held += family.filter(record => decisions.get(record) !== 'requeue').length;
        }
        this.logger.client.debug('[DecryptedEventCache] Pending operations adopted from a retired device', { requeued, held });
        return true;
    }

    async listOutbox(context, { roomId = null } = {}) {
        await this._migrateOutbox(context);
        context.assertCurrent('before outbox enumeration');
        const { scope } = this._getIdentity();
        const fields = { serverProfileId: scope.serverProfileId, userId: scope.userId, deviceId: scope.deviceId };
        if (roomId !== null) fields.roomId = roomId;
        const listed = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: outboxKeyPrefix('unsent', fields) });
        return (await this._readOutboxEntries(context, listed.recordKeys)).sort((a, b) => a.admissionOrder - b.admissionOrder);
    }

    async listAcceptedOutbox(context, { roomId }) {
        requireString(roomId, 'roomId');
        await this._migrateOutbox(context);
        context.assertCurrent('before accepted outbox enumeration');
        const { scope } = this._getIdentity();
        const fields = { serverProfileId: scope.serverProfileId, userId: scope.userId, deviceId: scope.deviceId, roomId };
        const listed = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: outboxKeyPrefix('accepted', fields) });
        return (await this._readOutboxEntries(context, listed.recordKeys)).sort((a, b) => a.admissionOrder - b.admissionOrder);
    }

    async _onOutboxRoomChain(roomKey, step) {
        const previous = this._outboxStepsByRoom.get(roomKey) ?? Promise.resolve();
        const run = previous.then(step);
        const settled = run.then(() => undefined, () => undefined);
        this._outboxStepsByRoom.set(roomKey, settled);
        settled.then(() => { if (this._outboxStepsByRoom.get(roomKey) === settled) this._outboxStepsByRoom.delete(roomKey); });
        return await run;
    }

    async readOutbox(roomId, clientEventId, context) {
        const identity = this._outboxIdentity(roomId, clientEventId);
        const roomKey = JSON.stringify([identity.serverProfileId, identity.userId, identity.deviceId, identity.roomId]);
        return await this._onOutboxRoomChain(roomKey, async () => {
            await this._migrateOutbox(context);
            const unsentKey = outboxRecordKey(identity, 'pending');
            const acceptedKey = outboxRecordKey(identity, 'adopted');
            const records = await this._readOutboxEntries(context, [unsentKey, acceptedKey]);
            if (records.length > 1) throw Object.assign(new Error(`[DecryptedEventCache] outbox holds two records: ${unsentKey} ${acceptedKey}`), { code: 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED' });
            return records[0] ?? null;
        });
    }

    _outboxOrderKey() {
        return outboxOrderKey(this._getIdentity().scope);
    }

    async _initializeOutboxOrder(context) {
        const key = this._outboxOrderKey();
        const existing = await readAvailableOutboxRecords(context, [key]);
        context.assertCurrent('after outbox order lookup');
        if (existing[0]?.record) return;
        const listed = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: `${SENDER_OUTBOX_KIND}:` });
        const keys = listed.recordKeys.filter(recordKey => !recordKey.startsWith(`${SENDER_OUTBOX_KIND}:bytes:`));
        const records = keys.length === 0 ? [] : await readAvailableOutboxRecords(context, keys);
        const { scope } = this._getIdentity();
        const admissionOrder = records.reduce((max, entry) => {
            const record = entry.record;
            if (record?.kind !== SENDER_OUTBOX_KIND || record.serverProfileId !== scope.serverProfileId || record.userId !== scope.userId
                || !Number.isSafeInteger(record.admissionOrder) || record.admissionOrder < 1) return max;
            return Math.max(max, record.admissionOrder);
        }, 0);
        context.assertCurrent('before outbox order initialization');
        await context.worker.writeEncryptedConversationCacheRecords({ records: [{ recordKey: key, record: { admissionOrder } }] });
        context.assertCurrent('after outbox order initialization');
    }

    async transitionOutbox(key, expected, next, context, extraRecords = []) {
        const roomKey = JSON.stringify([next.serverProfileId, next.userId, next.deviceId, next.roomId]);
        return await this._onOutboxRoomChain(roomKey, async () => {
            await this._migrateOutbox(context);
            const result = await readConversationCacheEntries(context.worker, [key]);
            context.assertCurrent('after outbox CAS read');
            const current = availableConversationCacheRecord(result[0]);
            const identity = outboxIdentity(next, next.roomId, next.clientEventId);
            if (current === null) {
                if (key === outboxRecordKey(identity, 'pending')) {
                    const [record] = await this._readOutboxEntries(context, [outboxRecordKey(identity, 'adopted')]);
                    if (record) return { status: 'moved', record };
                }
                return { status: 'absent' };
            }
            if (['admissionOrder', 'phase', 'revision'].some(field => current[field] !== expected[field])) return { status: 'stale', record: current };
            for (const extra of extraRecords) {
                if (!extra.expected) continue;
                const found = await readConversationCacheEntries(context.worker, [extra.recordKey]);
                const actual = availableConversationCacheRecord(found[0]);
                if (actual === null || ['admissionOrder', 'phase', 'revision'].some(field => actual[field] !== extra.expected[field])) return { status: 'stale', record: current };
            }
            assertOutboxRecord(next, outboxIdentity(current, current.roomId, current.clientEventId));
            if (next.revision !== current.revision + 1) throw new Error('Outbox revision must advance once');
            if (current.prepared !== null && JSON.stringify(current.prepared) !== JSON.stringify(next.prepared)) {
                const bytes = this._preparedCustody(current).commitData;
                if (!next.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(bytes))) throw new Error('Outbox replacement requires proof');
            }
            const nextKey = next.disposition === 'discarded' ? key : outboxRecordKey(identity, next.disposition);
            const records = [{ recordKey: nextKey, record: next.disposition === 'discarded' ? null : next }, ...(nextKey === key ? [] : [{ recordKey: key, record: null }]), ...extraRecords.map(({ recordKey, record }) => ({ recordKey, record }))];
            if (next.disposition !== 'pending') records.push(...outboxChunkKeys(current).map(recordKey => ({ recordKey, record: null })));
            context.assertCurrent('before outbox CAS write');
            await context.worker.writeEncryptedConversationCacheRecords({ records });
            context.assertCurrent('after outbox CAS write');
            return { status: 'applied', record: next };
        });
    }

    async applyOutboxEvent(record, event, context, extraRecords = []) {
        const reduced = reduceOutbox(record, event);
        if (reduced.record === record) return { status: 'applied', record, effects: reduced.effects };
        return await this.transitionOutbox(outboxRecordKey(outboxIdentity(record, record.roomId, record.clientEventId), record.disposition), record, reduced.record, context, extraRecords);
    }

    async admitOperation({ roomId, clientEventId, intent, parent = null }, context) {
        const identity = this._outboxIdentity(roomId, clientEventId);
        const roomKey = JSON.stringify([identity.serverProfileId, identity.userId, identity.deviceId, identity.roomId]);
        return await this._onOutboxRoomChain(roomKey, async () => {
            await this._migrateOutbox(context);
            const unsentKey = outboxRecordKey(identity, 'pending');
            const acceptedKey = outboxRecordKey(identity, 'adopted');
            const entries = await readConversationCacheEntries(context.worker, [unsentKey, acceptedKey, this._outboxOrderKey()]);
            const records = await this._validateOutboxEntries(context, entries.slice(0, 2));
            if (records.length > 1) throw Object.assign(new Error(`[DecryptedEventCache] outbox holds two records: ${unsentKey} ${acceptedKey}`), { code: 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED' });
            const existing = records[0];
            if (existing) {
                if (JSON.stringify(existing.intent) !== JSON.stringify(intent)) throw new Error('Outbox identity reused with different intent');
                return existing;
            }
            const admissionOrder = requireSafeInteger(requirePlainObject(availableConversationCacheRecord(entries[2]), 'outbox admission high-water mark').admissionOrder,
                'outbox admission high-water mark', { min: 0 });
            const record = { kind: SENDER_OUTBOX_KIND, ...identity,
                admissionOrder: admissionOrder + 1,
                phase: 'queued', revision: 0, admittedAt: new Date().toISOString(), intent: structuredClone(intent), prepared: null,
                provenUncommitted: [], upload: null, acceptedEvent: null, disposition: 'pending', failure: null };
            const extra = [];
            if (parent !== null) {
                const parentIdentity = this._outboxIdentity(roomId, intent.parentClientEventId);
                const parentRecord = { ...record, ...parentIdentity, intent: parent, admissionOrder: record.admissionOrder };
                record.admissionOrder += 1;
                extra.push({ recordKey: outboxKey(parentIdentity), record: parentRecord });
            }
            extra.push({ recordKey: this._outboxOrderKey(), record: { admissionOrder: record.admissionOrder } });
            assertOutboxRecord(record, identity);
            context.assertCurrent('before outbox admission write');
            await context.worker.writeEncryptedConversationCacheRecords({ records: [{ recordKey: outboxKey(identity), record }, ...extra] });
            context.assertCurrent('after outbox admission write');
            return record;
        });
    }

    _preparedBytesProven(record) {
        const commitData = this._preparedCustody(record).commitData;
        return record.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(commitData));
    }

    canDiscardOutbox(record) {
        if (record.prepared === null || ['awaiting', 'unresolvable', 'refused'].includes(record.failure?.kind)) return true;
        return this._preparedBytesProven(record);
    }

    async writeOutboxChunk(identity, chunkIndex, bytes, context) {
        await this._migrateOutbox(context);
        const recordKey = outboxChunkKey(identity, chunkIndex);
        context.assertCurrent('before outbox chunk write');
        await context.worker.writeEncryptedConversationCacheRecords({ records: [{ recordKey,
            record: { kind: `${SENDER_OUTBOX_KIND}:bytes`, ...identity, chunkIndex, bytes } }] });
        context.assertCurrent('after outbox chunk write');
    }

    async deleteUnadmittedOutboxChunks(identity, recordKeys, context) {
        if (recordKeys.length === 0) return;
        const cleanup = { worker: context.worker, assertCurrent() {} };
        const owner = await readAvailableOutboxRecords(cleanup, [outboxKey(identity)]);
        if (owner.length === 0 || owner[0].record !== null) return;
        await context.worker.writeEncryptedConversationCacheRecords({ records: recordKeys.map(recordKey => ({ recordKey, record: null })) });
    }

    async readOutboxChunk(record, chunkIndex, context) {
        await this._migrateOutbox(context);
        const recordKey = outboxChunkKey(this._outboxIdentity(record.roomId, record.clientEventId), chunkIndex);
        const result = await readConversationCacheEntries(context.worker, [recordKey]);
        context.assertCurrent('after outbox chunk read');
        const bytesRecord = availableConversationCacheRecord(result[0]);
        if (bytesRecord === null) throw Object.assign(new Error('Saved attachment bytes are unavailable on this device'), { code: 'OUTBOX_BYTES_UNAVAILABLE' });
        return requireString(bytesRecord.bytes, 'outbox chunk bytes');
    }

    async readSenderCustodyPayload(roomId, clientEventId, context) {
        return (await this.readOutbox(roomId, clientEventId, context))?.intent.payload ?? null;
    }

    async readSenderCustody(roomId, clientEventId, intent, context) {
        const record = await this.readOutbox(roomId, clientEventId, context);
        if (record === null || record.prepared === null) return null;
        if (JSON.stringify(record.intent.payload) !== JSON.stringify(intent.payload)
            || record.intent.visibleEventType !== intent.visibleEventType) throw new Error('Outbox intent mismatch');
        return this._preparedCustody(record);
    }

    _preparedCustody(record) {
        return { ...record, createdAt: record.prepared.createdAt,
            commitData: record.prepared.requestEvent === 'e2eeSendEncryptedRoomEvent' ? record.prepared.requestData : record.prepared.requestData.encryptedAttachmentEvent,
            application: { visibleEventType: record.intent.visibleEventType, payload: record.intent.payload } };
    }

    async persistSenderCustody({ roomId, clientEventId, createdAt, commitData }, context) {
        const record = await this.readOutbox(roomId, clientEventId, context);
        if (record === null || record.disposition === 'discarded') throw Object.assign(new Error('Outbox operation discarded'), { code: 'OUTBOX_DISCARDED' });
        if (record.prepared !== null && JSON.stringify(this._preparedCustody(record).commitData) !== JSON.stringify(commitData)) throw new Error('Immutable outbox preparation mismatch');
        record.prepared = commitData.visibleEventType === 'attachment.delete'
            ? { requestEvent: 'e2eeDeleteEncryptedRoomFileAttachment', requestData: {
                protocol: commitData.protocol, serverProfileId: commitData.serverProfileId, ciphersuite: commitData.ciphersuite,
                mlsProtocolVersion: commitData.mlsProtocolVersion, roomId, attachmentId: commitData.visibleTargetAttachmentId,
                deleterDeviceId: commitData.senderDeviceId, encryptedAttachmentEvent: commitData }, createdAt }
            : { requestEvent: 'e2eeSendEncryptedRoomEvent', requestData: commitData, createdAt };
        const result = await this.applyOutboxEvent(record, { type: 'reply', patch: { prepared: record.prepared } }, context);
        if (result.status !== 'applied') throw Object.assign(new Error('Outbox preparation changed'), { code: 'OUTBOX_CHANGED' });
        return this._preparedCustody(result.record);
    }

    async readSenderCustodyProvenUncommitted(roomId, clientEventId, commitData, context) {
        const record = await this.readOutbox(roomId, clientEventId, context);
        if (record === null || record.disposition === 'discarded') throw Object.assign(new Error('Outbox operation discarded'), { code: 'OUTBOX_DISCARDED' });
        return record.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(commitData));
    }

    async recordSenderCustodyProvenUncommitted({ roomId, clientEventId, commitData }, context) {
        const record = await this.readOutbox(roomId, clientEventId, context);
        if (record === null || record.disposition === 'discarded') throw Object.assign(new Error('Outbox operation discarded'), { code: 'OUTBOX_DISCARDED' });
        if (record.disposition !== 'pending' || JSON.stringify(this._preparedCustody(record).commitData) !== JSON.stringify(commitData)) throw new Error('Outbox proof binding mismatch');
        if (!record.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(commitData))) record.provenUncommitted.push(commitData);
        return await this.applyOutboxEvent(record, { type: 'reply', patch: { provenUncommitted: record.provenUncommitted } }, context);
    }

    async replaceSenderCustody({ roomId, clientEventId, createdAt, commitData, abandonedCommitData }, context) {
        const record = await this.readOutbox(roomId, clientEventId, context);
        if (record === null || record.disposition === 'discarded') throw Object.assign(new Error('Outbox operation discarded'), { code: 'OUTBOX_DISCARDED' });
        if (record.disposition !== 'pending' || !record.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(abandonedCommitData))) throw new Error('Outbox replacement requires durable non-commit proof');
        record.prepared = commitData.visibleEventType === 'attachment.delete'
            ? { requestEvent: 'e2eeDeleteEncryptedRoomFileAttachment', requestData: {
                protocol: commitData.protocol, serverProfileId: commitData.serverProfileId, ciphersuite: commitData.ciphersuite,
                mlsProtocolVersion: commitData.mlsProtocolVersion, roomId, attachmentId: commitData.visibleTargetAttachmentId,
                deleterDeviceId: commitData.senderDeviceId, encryptedAttachmentEvent: commitData }, createdAt }
            : { requestEvent: 'e2eeSendEncryptedRoomEvent', requestData: commitData, createdAt };
        const result = await this.applyOutboxEvent(record, { type: 'reply', patch: { prepared: record.prepared } }, context);
        if (result.status !== 'applied') throw Object.assign(new Error('Outbox preparation changed'), { code: 'OUTBOX_CHANGED' });
        return this._preparedCustody(result.record);
    }

    ownsSenderApplication(storedEvent) {
        const { scope } = this._getIdentity();
        return storedEvent.senderDeviceId === scope.deviceId && [
            'message.create', 'message.edit', 'message.delete', MESSAGE_HIDE_EVENT_TYPE, 'reaction.add', 'reaction.remove',
            'poll.create', 'poll.vote', 'attachment.add', 'attachment.delete'
        ].includes(storedEvent.visibleEventType);
    }

    async adoptSenderApplication(storedEvent, persistenceContext) {
        const application = await this.runSingleFlight(storedEvent, persistenceContext, async () => {
            return await this.adoptSenderCustody(storedEvent, persistenceContext);
        });
        if (!application) {
            throw Object.assign(new Error('[DecryptedEventCache] sender custody adoption did not resolve'), {
                code: 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED'
            });
        }
        persistenceContext.assertCurrent('before sender application delivery progress');
        this._rememberEvent(application.event);
        return application;
    }

    _assertSenderCustodyEvent(custody, identity, stored) {
        const integrityFailure = message => Object.assign(new Error(`[DecryptedEventCache] ${message}`), {
            code: 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED'
        });
        for (const [field, expected] of Object.entries({
            serverProfileId: identity.serverProfileId, roomId: identity.roomId,
            mlsGroupId: custody.commitData.mlsGroupId, groupSequence: custody.commitData.groupSequence,
            epoch: custody.commitData.epoch, eventKind: APPLICATION_EVENT_KIND,
            visibleEventType: custody.commitData.visibleEventType,
            visibleTargetEventId: custody.commitData.visibleTargetEventId,
            visibleTargetAttachmentId: custody.commitData.visibleTargetAttachmentId,
            senderUserId: identity.userId, senderDeviceId: identity.deviceId,
            recipientDeviceId: custody.commitData.recipientDeviceId, clientEventId: identity.clientEventId,
            mlsMessage: custody.commitData.mlsMessage, authenticatedData: custody.commitData.authenticatedData,
            createdAt: custody.createdAt
        })) {
            if (stored[field] !== expected) throw integrityFailure(`sender custody event.${field} mismatch`);
        }
    }

    async adoptSenderCustody(storedEvent, persistenceContext) {
        const stored = normalizeStoredEvent(storedEvent);
        if (!this.ownsSenderApplication(stored)) return null;
        const identity = this._outboxIdentity(stored.roomId, stored.clientEventId);
        const record = await this.readOutbox(stored.roomId, stored.clientEventId, persistenceContext);
        if (record === null || (record.prepared === null && record.disposition !== 'adopted')) return null;
        if (record.disposition === 'adopted') {
            if (!matchesSenderCustody(() => this._assertCachedEventMatchesStored(record.acceptedEvent, stored, 'outbox accepted event', 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED'))) return null;
            const durable = await this._restoreAdoptedSenderRecord(stored, persistenceContext);
            if (durable) return durable;
        } else if (!matchesSenderCustody(() => this._assertSenderCustodyEvent(this._preparedCustody(record), identity, stored))) return null;
        const application = { event: stored, visibleEventType: record.intent.visibleEventType, payload: record.intent.payload };
        const cacheRecord = this._applicationToCacheRecord(application);
        const adoption = await this.applyOutboxEvent(record, { type: 'adopted-by-history', event: cacheRecord.event }, persistenceContext, [
            { recordKey: this._recordKey(stored, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION), record: cacheRecord }
        ]);
        if (adoption.status !== 'applied') {
            if (['stale', 'moved'].includes(adoption.status)) return await this.adoptSenderCustody(storedEvent, persistenceContext);
            throw new Error('Outbox disappeared during adoption');
        }
        const remembered = this.rememberApplication(application, persistenceContext);
        return remembered;
    }

    async _restoreAdoptedSenderRecord(stored, persistenceContext) {
        persistenceContext.assertCurrent('before adopted sender record read');
        const [envelope] = await readConversationCacheEntries(persistenceContext.worker,
            [this._recordKey(stored, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION)]);
        persistenceContext.assertCurrent('after adopted sender record read');
        const record = availableConversationCacheRecord(envelope);
        return record === null ? null : this._adoptPersistedApplication(stored, record, 'adopted-sender-record', persistenceContext);
    }

    _applicationIdentity(application) {
        const record = this._applicationToCacheRecord(application);
        return JSON.stringify({ ...record, event: canonicalizeDecryptedProfileCacheEvent(record.event) });
    }

    hasApplication(eventId) {
        return this._decryptedEventsById.has(String(eventId));
    }

    getApplicationForEvent(storedEvent) {
        const stored = normalizeStoredEvent(storedEvent);
        const application = this.getApplication(stored.eventId);
        if (!application) {
            return null;
        }
        this._assertCachedEventMatchesStored(application.event, stored, 'decrypted application memory cache event');
        return application;
    }

    applicationValues() {
        return [...this._decryptedEventsById.values()];
    }

    getProtocolControl(eventId) {
        return this._decryptedProtocolControlEventsById.get(String(eventId)) || null;
    }
    getProtocolControlForEvent(storedEvent) {
        const stored = normalizeStoredEvent(storedEvent);
        const protocolControl = this.getProtocolControl(stored.eventId);
        if (!protocolControl) {
            return null;
        }
        this._assertCachedEventMatchesStored(
            protocolControl.event,
            stored,
            'decrypted protocol-control memory cache event'
        );
        return protocolControl;
    }


    mutationApplications(roomId, targetEventId) {
        const indexed = this._mutationApplicationsByTarget.get(mutationIndexKey(roomId, String(targetEventId)));
        return [...(indexed?.values() || [])]
            .sort((left, right) => left.event.groupSequence - right.event.groupSequence);
    }

    applyIndexedMutationsToMessage(message) {
        if (message.deletedAt || message.metadata?.e2eeProtocolControl) {
            return message;
        }
        const orderedMutations = this.mutationApplications(message.roomId, String(message.id));
        if (orderedMutations.length === 0) {
            return message;
        }
        const currentUserId = this._currentUser().id;
        let applied = message;
        for (const application of orderedMutations) {
            const envelope = this._applicationToConversationEnvelope(application, 'push');
            if (envelope.data === null) continue;
            applied = applyMutationEnvelopeToMessage(
                applied,
                envelope,
                currentUserId
            );
        }
        return applied;
    }

    computePollResultsForTarget(roomId, targetEventId, basePoll = null) {
        let poll = basePoll;
        if (!poll) {
            const baseApplication = this.getApplication(targetEventId);
            if (
                !baseApplication
                || baseApplication.visibleEventType !== 'poll.create'
                || baseApplication.event.roomId !== roomId
            ) {
                return null;
            }
            let optionTexts;
            try {
                optionTexts = requirePollOptionTexts(baseApplication.payload?.options, 'poll.create options');
            } catch (_) {
                return null;
            }
            poll = {
                optionTexts,
                multiChoice: baseApplication.payload?.multiChoice === true
            };
        }
        const votes = this.mutationApplications(roomId, targetEventId)
            .filter((application) => application.visibleEventType === 'poll.vote');
        const votesByVoter = {};
        for (const vote of votes) {
            const voterId = String(vote.event.senderUserId);
            const optionIndex = Number(vote.payload?.optionIndex);
            if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= poll.optionTexts.length) {
                continue;
            }
            if (poll.multiChoice) {
                const previous = votesByVoter[voterId] || [];
                const toggled = previous.includes(optionIndex)
                    ? previous.filter((index) => index !== optionIndex)
                    : [...previous, optionIndex].sort((left, right) => left - right);
                if (toggled.length === 0) {
                    delete votesByVoter[voterId];
                } else {
                    votesByVoter[voterId] = toggled;
                }
            } else {
                votesByVoter[voterId] = [optionIndex];
            }
        }
        const counts = poll.optionTexts.map(() => 0);
        for (const optionIndexes of Object.values(votesByVoter)) {
            for (const optionIndex of optionIndexes) {
                counts[optionIndex] += 1;
            }
        }
        const currentUserId = String(this._currentUser().id);
        return {
            options: poll.optionTexts.map((text, index) => ({ text, votes: counts[index] })),
            votesByVoter,
            userVotes: votesByVoter[currentUserId] ? [...votesByVoter[currentUserId]] : [],
            totalVotes: counts.reduce((sum, count) => sum + count, 0)
        };
    }

    rememberApplication(application, persistenceContext = null) {
        persistenceContext?.assertCurrent?.('before cache memory remember');
        const record = this._applicationToCacheRecord(application);
        const normalized = Object.freeze({
            event: record.event,
            visibleEventType: record.visibleEventType,
            payload: record.payload,
            restoredHistory: application.restoredHistory === true,
            provenance: application.provenance || null
        });
        const key = String(record.event.eventId);
        const existing = this._decryptedEventsById.get(key);
        if (existing && this._applicationIdentity(existing) !== this._applicationIdentity(application)) {
            throw new Error('[ConversationCryptoManager] decrypted event cache record mismatches existing memory record');
        }
        if (!existing) {
            persistenceContext?.assertCurrent?.('before cache memory effect');
            this._decryptedEventsById.set(key, normalized);
        }
        persistenceContext?.assertCurrent?.('before mutation index effect');
        this._indexMutationApplication(existing || normalized);
        persistenceContext?.assertCurrent?.('after cache memory remember');
        return existing || normalized;
    }

    async rememberAndPersistApplication(application, persistenceContext = null) {
        persistenceContext?.assertCurrent?.('before cache remember');
        const remembered = this.rememberApplication(application, persistenceContext);
        persistenceContext?.assertCurrent?.('before cache write');
        await this._persistApplication(remembered, persistenceContext?.worker || null);
        persistenceContext?.assertCurrent?.('after cache write');
        this._rememberEvent(remembered.event);
        return remembered;
    }
    async rememberAndPersistApplications(applications, persistenceContext) {
        const worker = persistenceContext?.worker;
        if (!worker || typeof worker.writeEncryptedConversationCacheRecords !== 'function') {
            throw new Error('[ConversationCryptoManager] E2EE encrypted conversation cache writer is unavailable');
        }
        persistenceContext.assertCurrent?.('before batch cache remember');
        const remembered = new Map();
        const records = [];
        for (const application of applications) {
            const value = this.rememberApplication(application, persistenceContext);
            const key = String(value.event.eventId);
            remembered.set(key, value);
            records.push({
                recordKey: this._recordKey(value.event, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION),
                record: this._applicationToCacheRecord(value)
            });
        }
        persistenceContext.assertCurrent?.('before batch cache write');
        await worker.writeEncryptedConversationCacheRecords({ records });
        persistenceContext.assertCurrent?.('after batch cache write');
        return remembered;
    }

    async adoptApplicationRecord(storedEvent, record, persistenceContext) {
        persistenceContext?.assertCurrent?.('before batch cache adopt');
        const adopted = this._adoptPersistedApplication(storedEvent, record, 'batch-cache-restore', persistenceContext);
        return adopted;
    }


    async readApplicationRecords(events, persistenceContext) {
        const worker = persistenceContext?.worker;
        if (!worker || typeof worker.readEncryptedConversationCacheRecords !== 'function') {
            throw new Error('[ConversationCryptoManager] E2EE encrypted conversation cache reader is unavailable');
        }
        const storedEvents = events.map((event) => normalizeStoredEvent(event));
        persistenceContext.assertCurrent?.('before batch cache read');
        const records = await readConversationCacheEntries(worker,
            storedEvents.map((stored) => this._recordKey(stored, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION)));
        persistenceContext.assertCurrent?.('after batch cache read');
        return records;
    }

    async restoreApplication(storedEvent, persistenceContext) {
        const stored = normalizeStoredEvent(storedEvent);
        const worker = persistenceContext?.worker;
        if (!worker || typeof worker.readEncryptedConversationCacheRecords !== 'function') {
            throw new Error('[ConversationCryptoManager] E2EE encrypted conversation cache reader is unavailable');
        }
        persistenceContext.assertCurrent?.('before single cache read');
        const [envelope] = await readConversationCacheEntries(worker,
            [this._recordKey(stored, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION)]);
        persistenceContext.assertCurrent?.('after single cache read');
        const record = availableConversationCacheRecord(envelope);
        if (this.ownsSenderApplication(stored)) {
            const application = await this.adoptSenderCustody(stored, persistenceContext);
            if (application) {
                persistenceContext.assertCurrent('before restored sender delivery progress');
                this._rememberEvent(application.event);
                return application;
            }
        }
        if (record === null) {
            return null;
        }
        const adopted = this._adoptPersistedApplication(
            stored,
            record,
            'single-cache-restore',
            persistenceContext
        );
        if (adopted) this._rememberEvent(adopted.event);
        return adopted;
    }

    async warmApplications(events, persistenceContext) {
        const candidates = [];
        for (const event of events) {
            const stored = normalizeStoredEvent(event);
            if (stored.eventKind !== APPLICATION_EVENT_KIND || !stored.visibleEventType || stored.retractedAt !== null) {
                continue;
            }
            const eventKey = String(stored.eventId);
            const cached = this._decryptedEventsById.get(eventKey);
            if (cached) {
                this._assertCachedEventMatchesStored(cached.event, stored, 'decrypted application warm memory event');
                continue;
            }
            if (this._decryptPromisesByEventId.has(eventKey)) {
                continue;
            }
            candidates.push(stored);
        }
        if (candidates.length === 0) {
            return Object.freeze({ candidateCount: 0, warmedCount: 0, roomId: null });
        }
        const worker = persistenceContext?.worker;
        persistenceContext?.assertCurrent?.('before cache warm read');
        const records = await readConversationCacheEntries(worker,
            candidates.map((stored) => this._recordKey(stored, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION)));
        persistenceContext?.assertCurrent?.('after cache warm read');
        let warmedCount = 0;
        for (let index = 0; index < candidates.length; index += 1) {
            const envelope = requirePlainObject(records[index], `decrypted application conversation cache warm records[${index}]`);
            if (envelope.status === 'found' && !this.ownsSenderApplication(candidates[index])) {
                const adopted = this._adoptPersistedApplication(
                    candidates[index],
                    envelope.record,
                    'cache-warm',
                    persistenceContext
                );
                if (adopted) {
                    warmedCount += 1;
                }
            }
        }
        return Object.freeze({ roomId: candidates[0].roomId, candidateCount: candidates.length, warmedCount });
    }

    rememberProtocolControl(protocolControl) {
        const record = this._protocolControlEventToCacheRecord(protocolControl);
        const normalized = Object.freeze({
            event: record.event,
            reason: record.reason,
            visibleNotice: record.visibleNotice,
            payload: record.payload
        });
        const key = String(record.event.eventId);
        const existing = this._decryptedProtocolControlEventsById.get(key);
        if (existing && JSON.stringify(this._protocolControlEventToCacheRecord(existing)) !== JSON.stringify(record)) {
            throw new Error('[ConversationCryptoManager] decrypted protocol-control cache record mismatches existing memory record');
        }
        if (!existing) {
            this._decryptedProtocolControlEventsById.set(key, normalized);
            this._rememberEvent(record.event);
        }
        return existing || normalized;
    }

    async rememberAndPersistProtocolControl(protocolControl, persistenceContext) {
        persistenceContext?.assertCurrent?.('before protocol-control cache remember');
        const remembered = this.rememberProtocolControl(protocolControl);
        persistenceContext?.assertCurrent?.('before protocol-control cache write');
        await this._persistProtocolControl(remembered, persistenceContext?.worker || null);
        persistenceContext?.assertCurrent?.('after protocol-control cache write');
        return remembered;
    }

    async restoreProtocolControl(storedEvent, persistenceContext) {
        const stored = normalizeStoredEvent(storedEvent);
        const worker = persistenceContext?.worker;
        if (!worker || typeof worker.readEncryptedConversationCacheRecords !== 'function') {
            throw new Error('[ConversationCryptoManager] E2EE encrypted conversation cache reader is unavailable');
        }
        persistenceContext?.assertCurrent?.('before protocol-control cache read');
        const [envelope] = await readConversationCacheEntries(worker,
            [this._recordKey(stored, DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION)]);
        persistenceContext?.assertCurrent?.('after protocol-control cache read');
        const record = availableConversationCacheRecord(envelope);
        if (record === null) {
            return null;
        }
        const protocolControl = this._protocolControlCacheRecordToEvent(
            requirePlainObject(record, 'decrypted protocol-control conversation cache record'),
            'decrypted protocol-control conversation cache record'
        );
        this._assertCachedEventMatchesStored(protocolControl.event, stored, 'decrypted protocol-control conversation cache record event');
        persistenceContext?.assertCurrent?.('before protocol-control cache adoption effect');
        return this.rememberProtocolControl(protocolControl);
    }

    async _listRoomCacheRecords(roomId, schemaVersion, persistenceContext) {
        const prefix = `${schemaVersion}:${roomId}:`;
        persistenceContext.assertCurrent('before history cache enumeration');
        const listed = await persistenceContext.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: prefix });
        persistenceContext.assertCurrent('after history cache enumeration');
        return requireArray(listed.recordKeys, 'history cache keys').map((recordKey) => {
            if (!recordKey.startsWith(prefix)) throw new Error('History export key escaped its room');
            return { recordKey, eventId: requireSafeInteger(recordKey.slice(prefix.length), 'cache eventId', { min: 1 }) };
        }).sort((left, right) => left.eventId - right.eventId);
    }

    async _readRoomCacheRecords(page, roomId, persistenceContext) {
        const records = await readConversationCacheEntries(persistenceContext.worker, page.map(({ recordKey }) => recordKey));
        persistenceContext.assertCurrent('after history cache page read');
        for (const [index, envelope] of records.entries()) {
            const record = availableConversationCacheRecord(envelope);
            if (record === null) throw new Error('History cache record disappeared during export');
            if (record.roomId !== roomId || record.event.roomId !== roomId
                || record.event.eventId !== page[index].eventId) {
                throw new Error('History cache record does not match its key or profile');
            }
        }
        return records;
    }

    async listLocalHistoryRooms(persistenceContext) {
        const rooms = new Set();
        for (const schemaVersion of [DECRYPTED_EVENT_CACHE_SCHEMA_VERSION, DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION]) {
            const prefix = `${schemaVersion}:`;
            persistenceContext.assertCurrent('before local room enumeration');
            const listed = await persistenceContext.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: prefix });
            persistenceContext.assertCurrent('after local room enumeration');
            const keys = requireArray(listed.recordKeys, 'local room cache keys');
            for (let offset = 0; offset < keys.length; offset += APPLICATION_EXPORT_PAGE_MAX_RECORDS) {
                const page = keys.slice(offset, offset + APPLICATION_EXPORT_PAGE_MAX_RECORDS).map((recordKey) => {
                    if (!recordKey.startsWith(prefix)) throw new Error('Local room cache key escaped its schema');
                    const separator = recordKey.lastIndexOf(':');
                    const roomId = requireString(recordKey.slice(prefix.length, separator), 'local cache roomId');
                    const eventId = requireSafeInteger(recordKey.slice(separator + 1), 'local cache eventId', { min: 1 });
                    return { recordKey, roomId, eventId };
                });
                const records = await readConversationCacheEntries(persistenceContext.worker, page.map((entry) => entry.recordKey));
                persistenceContext.assertCurrent('after local room cache read');
                for (const [index, envelope] of records.entries()) {
                    const key = page[index];
                    const record = requirePlainObject(availableConversationCacheRecord(envelope), 'local room cache record');
                    if (record.roomId !== key.roomId || record.event.roomId !== key.roomId
                        || record.event.eventId !== key.eventId || record.event.serverProfileId !== this._getIdentity().scope.serverProfileId) {
                        throw new Error('Local room cache record does not match its key or profile');
                    }
                    const committed = schemaVersion === DECRYPTED_EVENT_CACHE_SCHEMA_VERSION
                        ? this._cacheRecordToApplication(record, 'local room cache record')
                        : this._protocolControlCacheRecordToEvent(record, 'local room protocol-control record');
                    if (committed) rooms.add(key.roomId);
                }
            }
        }
        persistenceContext.assertCurrent('before local room discovery result');
        return [...rooms].sort();
    }

    async readLocalHistoryPage({ roomId, limit, anchorSequence = null, persistenceContext }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const pageLimit = requireSafeInteger(limit, 'limit', { min: 1 });
        const before = anchorSequence === null ? null : requireSafeInteger(anchorSequence, 'anchorSequence', { min: 1 });
        for (const schemaVersion of [DECRYPTED_EVENT_CACHE_SCHEMA_VERSION, DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION]) {
            const listed = await this._listRoomCacheRecords(normalizedRoomId, schemaVersion, persistenceContext);
            for (let offset = 0; offset < listed.length; offset += APPLICATION_EXPORT_PAGE_MAX_RECORDS) {
                const records = await this._readRoomCacheRecords(listed.slice(offset, offset + APPLICATION_EXPORT_PAGE_MAX_RECORDS), normalizedRoomId, persistenceContext);
                for (const { record } of records) {
                    persistenceContext.assertCurrent('before local history adoption');
                    if (record.event.serverProfileId !== this._getIdentity().scope.serverProfileId) throw new Error('Local history cache record escaped its profile');
                    if (schemaVersion === DECRYPTED_EVENT_CACHE_SCHEMA_VERSION) {
                        this._adoptPersistedApplication(record.event, record, 'local-history', persistenceContext);
                    } else {
                        this.rememberProtocolControl(this._protocolControlCacheRecordToEvent(record, 'local protocol-control record'));
                    }
                }
            }
        }
        persistenceContext.assertCurrent('before local history result');
        const roomApplications = [...this._decryptedEventsById.values()].filter((application) => application.event.roomId === normalizedRoomId);
        const hiddenTargets = new Set(roomApplications.filter((application) => application.visibleEventType === MESSAGE_HIDE_EVENT_TYPE
            && this._applicationToConversationEnvelope(application, 'history').data !== null)
            .map((application) => application.event.visibleTargetEventId));
        const deletions = new Map();
        for (const application of roomApplications) {
            if (application.visibleEventType !== 'message.delete') continue;
            if (this._applicationToConversationEnvelope(application, 'history').data === null) continue;
            const target = application.event.visibleTargetEventId;
            const existing = deletions.get(target);
            if (!existing || existing.event.groupSequence < application.event.groupSequence) deletions.set(target, application);
        }
        const applications = roomApplications.filter((application) => ['message.create', 'poll.create'].includes(application.visibleEventType)
            && !hiddenTargets.has(application.event.eventId));
        const protocolControls = [...this._decryptedProtocolControlEventsById.values()].filter((control) => control.event.roomId === normalizedRoomId);
        const ordered = [...applications.map((application) => {
            const deletion = deletions.get(application.event.eventId);
            const event = deletion ? { ...application.event, retractedAt: deletion.event.createdAt, retractedBy: deletion.event.senderUserId } : application.event;
            return { application, event };
        }), ...protocolControls.map((protocolControl) => ({ protocolControl, event: protocolControl.event }))]
            .filter((entry) => before === null || entry.event.groupSequence < before)
            .sort((left, right) => left.event.groupSequence - right.event.groupSequence);
        return Object.freeze({ entries: ordered.slice(-pageLimit), hasMore: ordered.length > pageLimit });
    }

    async exportApplicationRecordPage({ roomId, startEventId, endEventId, afterEventId, limit, persistenceContext }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const start = startEventId === null ? null : requireSafeInteger(startEventId, 'startEventId', { min: 1 });
        const end = endEventId === null ? null : requireSafeInteger(endEventId, 'endEventId', { min: 1 });
        const after = afterEventId === null ? null : requireSafeInteger(afterEventId, 'afterEventId', { min: 1 });
        const pageLimit = requireSafeInteger(limit, 'limit', { min: 1 });
        if (pageLimit > APPLICATION_EXPORT_PAGE_MAX_RECORDS) {
            throw new Error(`[DecryptedEventCache] application export page limit exceeds ${APPLICATION_EXPORT_PAGE_MAX_RECORDS}`);
        }
        const matching = (await this._listRoomCacheRecords(normalizedRoomId, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION, persistenceContext))
            .filter(({ eventId }) => (start === null || eventId >= start) && (end === null || eventId <= end) && (after === null || eventId > after));
        const page = matching.slice(0, pageLimit);
        const records = [];
        if (page.length > 0) {
            const envelopes = await this._readRoomCacheRecords(page, normalizedRoomId, persistenceContext);
            for (const [index, envelope] of envelopes.entries()) {
                const application = this._cacheRecordToApplication(envelope.record, 'history export record');
                if (application) {
                    if (application.visibleEventType === MESSAGE_HIDE_EVENT_TYPE) continue;
                    if (application.event.roomId !== normalizedRoomId || application.event.eventId !== page[index].eventId) throw new Error('History cache record does not match its key');
                    records.push(this._applicationToCacheRecord(application));
                }
            }
        }
        const complete = matching.length <= pageLimit;
        return Object.freeze({ records: Object.freeze(records), complete, nextAfterEventId: complete ? null : page.at(-1).eventId });
    }

    async importApplicationRecords({ roomId, records, provenance, persistenceContext } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedRecords = requireArray(records, 'records');
        const normalizedProvenance = requirePlainObject(provenance, 'provenance');
        const importedApplications = new Map();
        let importedCount = 0;
        for (const record of normalizedRecords) {
            persistenceContext?.assertCurrent?.('before imported cache record');
            requirePlainObject(record, 'history transfer record');
            if (requireString(record.roomId, 'record.roomId') !== normalizedRoomId) {
                throw new Error('[ConversationCryptoManager] history transfer record roomId does not match');
            }
            const application = this._cacheRecordToApplication(record, 'history transfer record');
            if (!application) {
                continue;
            }
            if (application.event.roomId !== normalizedRoomId) {
                throw new Error('[ConversationCryptoManager] history transfer event roomId does not match');
            }
            const key = String(application.event.eventId);
            const existing = this._decryptedEventsById.get(key);
            if (existing && this._applicationIdentity(existing) !== this._applicationIdentity(application)) {
                throw new Error('[ConversationCryptoManager] imported history record mismatches existing cache record');
            }
            const restoredApplication = existing || Object.freeze({
                event: application.event,
                visibleEventType: application.visibleEventType,
                payload: application.payload,
                restoredHistory: true,
                provenance: normalizedProvenance
            });
            importedApplications.set(key, restoredApplication);
            if (!existing) {
                persistenceContext?.assertCurrent?.('before imported cache memory effect');
                this._decryptedEventsById.set(key, restoredApplication);
                this._rememberEvent(restoredApplication.event);
                this._indexMutationApplication(restoredApplication);
            }
            persistenceContext?.assertCurrent?.('before imported cache write');
            await this._persistImportedApplication(restoredApplication, persistenceContext?.worker || this._getIdentity().worker);
            persistenceContext?.assertCurrent?.('after imported cache write');
            this._assertImportedApplicationsCurrent(importedApplications);
            if (!existing) {
                importedCount += 1;
            }
        }
        persistenceContext?.assertCurrent?.('before imported cache result');
        this._assertImportedApplicationsCurrent(importedApplications);
        return Object.freeze({ roomId: normalizedRoomId, importedCount, eventIds: Object.freeze(Array.from(importedApplications.values(), (application) => application.event.eventId)) });
    }

    _assertImportedApplicationsCurrent(applications) {
        for (const [key, application] of applications) {
            if (this._decryptedEventsById.get(key) !== application) {
                throw new Error('[DecryptedEventCache] imported application memory was retired');
            }
        }
    }

    async _persistImportedApplication(application, worker) {
        const existing = this._applicationWriteDispositions.get(application);
        if (existing?.status === 'durable') {
            return;
        }
        if (existing?.status === 'pending') {
            return existing.promise;
        }
        const disposition = { ...createDeferredClaim(), status: 'pending', error: null };
        this._applicationWriteDispositions.set(application, disposition);
        try {
            await this._persistApplication(application, worker);
        } catch (error) {
            disposition.status = 'failed';
            disposition.error = error;
            disposition.reject(error);
            return disposition.promise;
        }
        disposition.status = 'durable';
        disposition.resolve();
        return disposition.promise;
    }

    async runSingleFlight(storedEvent, persistenceContext, operation) {
        const stored = normalizeStoredEvent(storedEvent);
        const key = String(stored.eventId);
        persistenceContext?.assertCurrent?.('before single-flight memory lookup');
        const cached = this.getApplicationForEvent(stored);
        if (cached) {
            return cached;
        }
        const existing = this._decryptPromisesByEventId.get(key);
        if (existing && sameClaimEnvelope(this._decryptClaimEvents.get(existing), stored)) {
            const application = await existing;
            persistenceContext?.assertCurrent?.('after single-flight wait');
            if (application) {
                this._assertCachedEventMatchesStored(application.event, stored, 'single-flight resolved event');
            }
            return application;
        }
        if (typeof operation !== 'function') {
            throw new Error('[DecryptedEventCache] single-flight operation is required');
        }
        const claim = createDeferredClaim();
        if (!existing) {
            this._decryptPromisesByEventId.set(key, claim.promise);
            this._decryptClaimEvents.set(claim.promise, stored);
        }
        Promise.resolve()
            .then(operation)
            .then(claim.resolve, claim.reject);
        try {
            const application = await claim.promise;
            persistenceContext?.assertCurrent?.('after single-flight operation');
            return application;
        } finally {
            if (this._decryptPromisesByEventId.get(key) === claim.promise) {
                this._decryptPromisesByEventId.delete(key);
            }
        }
    }

    async runBatchSingleFlight(events, persistenceContext, operation) {
        if (typeof operation !== 'function') {
            throw new Error('[DecryptedEventCache] batch single-flight operation is required');
        }
        const results = new Map();
        const failures = new Map();
        const waits = [];
        const claimed = [];
        for (const input of events) {
            const event = normalizeStoredEvent(input);
            const key = String(event.eventId);
            persistenceContext?.assertCurrent?.('before batch single-flight memory lookup');
            const cached = this.getApplicationForEvent(event);
            if (cached) {
                results.set(key, cached);
                continue;
            }
            const existing = this._decryptPromisesByEventId.get(key);
            if (existing && sameClaimEnvelope(this._decryptClaimEvents.get(existing), event)) {
                waits.push(existing.then((value) => {
                    persistenceContext?.assertCurrent?.('after batch single-flight wait');
                    if (value) {
                        this._assertCachedEventMatchesStored(value.event, event, 'batch single-flight resolved event');
                    }
                    results.set(key, value);
                }, (error) => {
                    if (!unavailableSenderCode(error)) throw error;
                    persistenceContext?.assertCurrent?.('after batch single-flight wait');
                    failures.set(key, error);
                }));
                continue;
            }
            const claim = createDeferredClaim();
            if (!existing) {
                this._decryptPromisesByEventId.set(key, claim.promise);
                this._decryptClaimEvents.set(claim.promise, event);
            }
            claimed.push({ event, key, claim });
            waits.push(claim.promise.then((value) => results.set(key, value), (error) => {
                if (!failures.has(key)) throw error;
            }));
        }
        if (claimed.length > 0) {
            Promise.resolve()
                .then(() => operation(claimed.map(({ event }) => event)))
                .then((outcome) => {
                    if (!(outcome?.applications instanceof Map) || !(outcome?.failures instanceof Map)) {
                        throw new Error('[DecryptedEventCache] batch single-flight operation must return applications and failures Maps');
                    }
                    for (const { key, claim } of claimed) {
                        const failure = outcome.failures.get(key);
                        if (failure !== undefined) failures.set(key, failure);
                        if (failure !== undefined && unavailableSenderCode(failure)) claim.reject(failure);
                        else claim.resolve(outcome.applications.get(key) || null);
                    }
                })
                .catch((error) => {
                    for (const { claim } of claimed) {
                        claim.reject(error);
                    }
                })
                .finally(() => {
                    for (const { key, claim } of claimed) {
                        if (this._decryptPromisesByEventId.get(key) === claim.promise) {
                            this._decryptPromisesByEventId.delete(key);
                        }
                    }
                });
        }
        await Promise.all(waits);
        persistenceContext?.assertCurrent?.('after batch single-flight operation');
        return { results, failures };
    }

    _indexMutationApplication(application) {
        const targetEventId = mutationTargetEventId(application);
        if (!targetEventId) {
            return;
        }
        const key = mutationIndexKey(application.event.roomId, targetEventId);
        let byMutationEventId = this._mutationApplicationsByTarget.get(key);
        if (!byMutationEventId) {
            byMutationEventId = new Map();
            this._mutationApplicationsByTarget.set(key, byMutationEventId);
        }
        byMutationEventId.set(String(application.event.eventId), application);
    }

    _recordKey(event, cacheSchemaVersion) {
        const stored = canonicalizeDecryptedProfileCacheEvent(event);
        return `${requireString(cacheSchemaVersion, 'cacheSchemaVersion')}:${stored.roomId}:${String(stored.eventId)}`;
    }

    _assertCachedEventMatchesStored(cachedEvent, storedEvent, fieldName, errorCode = null) {
        const cached = canonicalizeDecryptedProfileCacheEvent(cachedEvent, `${fieldName}.cachedEvent`);
        const stored = canonicalizeDecryptedProfileCacheEvent(storedEvent, `${fieldName}.storedEvent`);
        if (JSON.stringify(cached) !== JSON.stringify(stored)) {
            const error = new Error(`[ConversationCryptoManager] ${fieldName} does not match stored encrypted event`);
            if (errorCode !== null) error.code = errorCode;
            throw error;
        }
        return stored;
    }

    _inspectApplicationPayload(payload, event, source) {
        const inspection = inspectChatDtoStructure(payload);
        if (!inspection.accepted) {
            this._recordRejectedApplicationStructure({ event, source, inspection });
        }
        return inspection;
    }

    _cacheRecordToApplication(record, fieldName, source = 'persisted-cache-record') {
        assertExactObjectFields(record, [
            'kind', 'schemaVersion', 'roomId', 'event', 'visibleEventType', 'clock', 'payload'
        ], fieldName);
        if (requireString(record.kind, `${fieldName}.kind`) !== DECRYPTED_EVENT_CACHE_KIND) {
            throw new Error('[ConversationCryptoManager] decrypted event cache record kind is not supported');
        }
        assertExactObjectFields(record.event, DECRYPTED_EVENT_CACHE_EVENT_FIELDS, `${fieldName}.event`);
        if (requireString(record.schemaVersion, `${fieldName}.schemaVersion`) !== DECRYPTED_EVENT_CACHE_SCHEMA_VERSION) {
            throw new Error('[ConversationCryptoManager] decrypted event cache record schemaVersion is not supported');
        }
        requireLegacyApplicationClock(record.clock, `${fieldName}.clock`);
        const event = projectDecryptedProfileCacheEvent(record.event, `${fieldName}.event`);
        const payload = requirePlainObject(record.payload, `${fieldName}.payload`);
        if (!this._inspectApplicationPayload(payload, event, source).accepted) {
            return null;
        }
        return Object.freeze({
            event,
            visibleEventType: requireString(record.visibleEventType, `${fieldName}.visibleEventType`),
            payload,
            restoredHistory: false,
            provenance: null
        });
    }

    _applicationToCacheRecord(application) {
        requirePlainObject(application, 'application');
        const event = projectDecryptedProfileCacheEvent(application.event, 'application.event');
        const payload = requirePlainObject(application.payload, 'application.payload');
        const inspection = this._inspectApplicationPayload(payload, event, 'cache-write');
        if (!inspection.accepted) {
            const error = new Error('[ConversationCryptoManager] application payload exceeds structural contract');
            error.code = 'E2EE_APPLICATION_PAYLOAD_STRUCTURE_INVALID';
            error.inspection = inspection;
            throw error;
        }
        return Object.freeze({
            kind: DECRYPTED_EVENT_CACHE_KIND,
            schemaVersion: DECRYPTED_EVENT_CACHE_SCHEMA_VERSION,
            roomId: event.roomId,
            event,
            visibleEventType: requireString(application.visibleEventType, 'application.visibleEventType'),
            clock: null,
            payload
        });
    }

    _adoptPersistedApplication(storedEvent, record, source = 'persisted-cache-record', persistenceContext = null) {
        persistenceContext?.assertCurrent?.('before persisted cache adoption');
        const stored = normalizeStoredEvent(storedEvent);
        const application = this._cacheRecordToApplication(
            requirePlainObject(record, 'decrypted application conversation cache record'),
            'decrypted application conversation cache record',
            source
        );
        if (!application) {
            return null;
        }
        this._assertCachedEventMatchesStored(application.event, stored, 'decrypted application conversation cache record event');
        const key = String(stored.eventId);
        const existing = this._decryptedEventsById.get(key);
        if (existing && this._applicationIdentity(existing) !== this._applicationIdentity(application)) {
            throw new Error('[ConversationCryptoManager] decrypted event cache record mismatches existing memory record');
        }
        if (existing) {
            return existing;
        }
        const restored = Object.freeze({
            event: application.event,
            visibleEventType: application.visibleEventType,
            payload: application.payload,
            restoredHistory: application.restoredHistory === true,
            provenance: application.provenance || null
        });
        persistenceContext?.assertCurrent?.('before persisted cache adoption effect');
        this._decryptedEventsById.set(key, restored);
        this._indexMutationApplication(restored);
        persistenceContext?.assertCurrent?.('after persisted cache adoption effect');
        this.logger.client.debug('[DecryptedEventCache] adoption evidence', {
            version: 1, stage: 'persisted-adoption', atMs: Date.now(),
            eventId: String(stored.eventId), mlsGroupId: stored.mlsGroupId, source
        });
        return restored;
    }

    async _persistApplication(application, workerOverride = null) {
        const record = this._applicationToCacheRecord(application);
        const worker = workerOverride || this._getIdentity().worker;
        if (!worker || typeof worker.writeEncryptedConversationCacheRecords !== 'function') {
            throw new Error('[ConversationCryptoManager] E2EE encrypted conversation cache writer is unavailable');
        }
        await worker.writeEncryptedConversationCacheRecords({
            records: [{ recordKey: this._recordKey(record.event, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION), record }]
        });
    }

    _protocolControlCacheRecordToEvent(record, fieldName) {
        assertExactObjectFields(record, ['kind', 'schemaVersion', 'roomId', 'event', 'reason', 'visibleNotice', 'payload'], fieldName);
        if (requireString(record.kind, `${fieldName}.kind`) !== DECRYPTED_PROTOCOL_CONTROL_CACHE_KIND) {
            throw new Error('[ConversationCryptoManager] decrypted protocol-control cache record kind is not supported');
        }
        if (requireString(record.schemaVersion, `${fieldName}.schemaVersion`) !== DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION) {
            throw new Error('[ConversationCryptoManager] decrypted protocol-control cache record schemaVersion is not supported');
        }
        const event = projectDecryptedProfileCacheEvent(record.event, `${fieldName}.event`);
        return Object.freeze({
            event,
            reason: requireString(record.reason, `${fieldName}.reason`),
            visibleNotice: requireString(record.visibleNotice, `${fieldName}.visibleNotice`),
            payload: normalizeKeyChangeNoticePayload(record.payload, `${fieldName}.payload`)
        });
    }

    _protocolControlEventToCacheRecord(protocolControl) {
        requirePlainObject(protocolControl, 'protocolControl');
        const event = projectDecryptedProfileCacheEvent(protocolControl.event, 'protocolControl.event');
        return Object.freeze({
            kind: DECRYPTED_PROTOCOL_CONTROL_CACHE_KIND,
            schemaVersion: DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION,
            roomId: event.roomId,
            event,
            reason: requireString(protocolControl.reason, 'protocolControl.reason'),
            visibleNotice: requireString(protocolControl.visibleNotice, 'protocolControl.visibleNotice'),
            payload: normalizeKeyChangeNoticePayload(protocolControl.payload, 'protocolControl.payload')
        });
    }

    async _persistProtocolControl(protocolControl, workerOverride = null) {
        const record = this._protocolControlEventToCacheRecord(protocolControl);
        const worker = workerOverride || this._getIdentity().worker;
        if (!worker || typeof worker.writeEncryptedConversationCacheRecords !== 'function') {
            throw new Error('[ConversationCryptoManager] E2EE encrypted conversation cache writer is unavailable');
        }
        await worker.writeEncryptedConversationCacheRecords({
            records: [{ recordKey: this._recordKey(record.event, DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION), record }]
        });
    }
}

export default DecryptedEventCache;

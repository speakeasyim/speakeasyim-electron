import { MESSAGE_HIDE_EVENT_TYPE } from '../../../shared/e2eeDeliveryContract.mjs';
import { readConversationCacheEntries } from './conversationCacheEntries.js';
import { ROOM_UPLOAD_CHUNK_BYTES, ROOM_UPLOAD_MAX_CHUNKS } from '../../../shared/roomDtoContract.mjs';
import { base64UrlEncode, base64UrlDecode, DECRYPTED_EVENT_CACHE_SCHEMA_VERSION, APPLICATION_EVENT_PLAINTEXT_VERSION, APPLICATION_EVENT_KIND, E2EE_PROTOCOL, E2EE_CIPHERSUITE, E2EE_MLS_PROTOCOL_VERSION } from './contracts.js';
import { parseStoredAuthenticatedData, normalizeStoredEvent } from './normalizers.js';
import { defineRecordKind, readRecord, ValidationRefusal } from '../clientRecordContract.js';
import { E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE } from '../e2eeStorageSchema.js';
import { inspectChatDtoStructure } from '../../../shared/chatDtoContract.mjs';

export const SENDER_OUTBOX_KIND = 'speakeasy-sender-outbox-v2';
export const SENDER_OUTBOX_ACCEPTED_PREFIX = `${SENDER_OUTBOX_KIND}:accepted:`;
export const SENDER_OUTBOX_SPLIT_MARKER_PREFIX = 'sender-outbox-accepted-split:';
const OUTBOX_IDENTITY_FIELDS = ['serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId'];

function requirePlainObject(value, name) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ValidationRefusal('record_invalid', `${name} must be an object`);
    return value;
}

function requireString(value, name) {
    if (typeof value !== 'string' || value.length === 0) throw new ValidationRefusal('record_invalid', `${name} must be a string`);
    return value;
}

function requireSafeInteger(value, name, { min = 0 } = {}) {
    if (!Number.isSafeInteger(value) || value < min) throw new ValidationRefusal('record_invalid', `${name} must be a safe integer`);
    return value;
}

function assertExactObjectFields(value, fields, name) {
    requirePlainObject(value, name);
    const expected = new Set(fields);
    if (Object.keys(value).some(key => !expected.has(key)) || fields.some(key => !Object.hasOwn(value, key))) throw new ValidationRefusal('record_invalid', `${name} fields mismatch`);
    return value;
}

function parseRecordIdentity(text) {
    try { return JSON.parse(text); }
    catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new ValidationRefusal('record_invalid', error.message);
    }
}

const SENDER_CUSTODY_SCHEMA = 'speakeasy-sender-application-custody-v1';
function requireLegacyClockInteger(value, fieldName, { min }) {
    if (!Number.isSafeInteger(value) || value < min) {
        throw new ValidationRefusal('record_invalid', `[DecryptedEventCache] ${fieldName} must be a safe integer >= ${min}`);
    }
}

export function requireLegacyApplicationClock(value, fieldName) {
    if (value === null) {
        return;
    }
    assertExactObjectFields(value, ['epoch', 'own', 'seen'], fieldName);
    requireLegacyClockInteger(value.epoch, `${fieldName}.epoch`, { min: 0 });
    requireLegacyClockInteger(value.own, `${fieldName}.own`, { min: 1 });
    const seen = requirePlainObject(value.seen, `${fieldName}.seen`);
    for (const deviceId of Object.keys(seen)) {
        const entry = assertExactObjectFields(seen[deviceId], ['e', 'c', 'at'], `${fieldName}.seen.${deviceId}`);
        requireLegacyClockInteger(entry.e, `${fieldName}.seen.${deviceId}.e`, { min: 0 });
        requireLegacyClockInteger(entry.c, `${fieldName}.seen.${deviceId}.c`, { min: 1 });
        requireLegacyClockInteger(entry.at, `${fieldName}.seen.${deviceId}.at`, { min: 0 });
    }
}

const legacyValidator = {
    _assertSenderCustody(record, identity) {
        assertExactObjectFields(record, ['kind', 'schemaVersion', ...Object.keys(identity), 'createdAt', 'intent', 'application', 'commitData'], 'sender custody record');
        if (record.kind !== 'sender-application-custody' || record.schemaVersion !== SENDER_CUSTODY_SCHEMA) {
            throw new ValidationRefusal('record_invalid', '[DecryptedEventCache] sender custody schema mismatch');
        }
        for (const [field, value] of Object.entries(identity)) {
            if (record[field] !== value) throw new ValidationRefusal('record_invalid', `[DecryptedEventCache] sender custody ${field} mismatch`);
        }
        const application = requirePlainObject(record.application, 'sender custody application');
        assertExactObjectFields(application, ['version', 'visibleEventType', 'clock', 'payload'], 'sender custody application');
        const intent = requirePlainObject(record.intent, 'sender custody intent');
        assertExactObjectFields(intent, ['visibleEventType', 'visibleTargetEventId', 'visibleTargetAttachmentId', 'recipientDeviceId', 'payload'], 'sender custody intent');
        const commitData = requirePlainObject(record.commitData, 'sender custody commitData');
        assertExactObjectFields(commitData, ['protocol', 'serverProfileId', 'ciphersuite', 'mlsProtocolVersion',
            'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'eventKind', 'visibleEventType',
            'visibleTargetEventId', 'visibleTargetAttachmentId', 'senderDeviceId', 'recipientDeviceId',
            'clientEventId', 'reservationId', 'mlsMessage', 'authenticatedData'], 'sender custody commitData');
        const aad = parseStoredAuthenticatedData(commitData.authenticatedData, 'sender custody authenticatedData');
        if (application.version !== APPLICATION_EVENT_PLAINTEXT_VERSION
            || application.visibleEventType !== intent.visibleEventType
            || JSON.stringify(application.payload) !== JSON.stringify(intent.payload)) {
            throw new ValidationRefusal('record_invalid', '[DecryptedEventCache] sender custody application mismatch');
        }
        requireLegacyApplicationClock(application.clock, 'sender custody clock');
        if ((application.clock !== null && application.clock.epoch !== commitData.epoch) || !inspectChatDtoStructure(application.payload).accepted) {
            throw new ValidationRefusal('record_invalid', '[DecryptedEventCache] sender custody plaintext contract mismatch');
        }
        for (const [field, value] of Object.entries({
            protocol: E2EE_PROTOCOL, ciphersuite: E2EE_CIPHERSUITE, mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION,
            serverProfileId: identity.serverProfileId, roomId: identity.roomId,
            senderDeviceId: identity.deviceId, clientEventId: identity.clientEventId,
            eventKind: APPLICATION_EVENT_KIND, visibleEventType: intent.visibleEventType,
            visibleTargetEventId: intent.visibleTargetEventId,
            visibleTargetAttachmentId: intent.visibleTargetAttachmentId, recipientDeviceId: intent.recipientDeviceId
        })) {
            if (commitData[field] !== value) throw new ValidationRefusal('record_invalid', `[DecryptedEventCache] sender custody commit ${field} mismatch`);
        }
        for (const field of ['protocol', 'serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch', 'eventKind', 'visibleEventType', 'visibleTargetEventId', 'visibleTargetAttachmentId', 'senderDeviceId', 'clientEventId']) {
            if (aad[field] !== commitData[field]) throw new ValidationRefusal('record_invalid', `[DecryptedEventCache] sender custody AAD ${field} mismatch`);
        }
        if (aad.senderUserId !== identity.userId || aad.createdAt !== record.createdAt) {
            throw new ValidationRefusal('record_invalid', '[DecryptedEventCache] sender custody authenticated identity mismatch');
        }
        requireString(commitData.mlsMessage, 'sender custody mlsMessage');
        requireString(commitData.reservationId, 'sender custody reservationId');
        return record;
    },

    _assertSenderCustodyProof(proof, identity) {
        assertExactObjectFields(proof, ['kind', 'schemaVersion', ...Object.keys(identity), 'commitData'], 'sender custody proof');
        if (proof.kind !== 'sender-application-proven-uncommitted' || proof.schemaVersion !== SENDER_CUSTODY_SCHEMA
            || Object.entries(identity).some(([field, value]) => proof[field] !== value)) {
            throw new ValidationRefusal('record_invalid', '[DecryptedEventCache] sender custody proof identity mismatch');
        }
        return proof;
    }

};

export function assertOutboxRecord(record, identity) {
    assertExactObjectFields(record, ['kind', ...Object.keys(identity), 'admissionOrder', 'admittedAt', 'intent', 'prepared', 'provenUncommitted', 'upload', 'acceptedEvent', 'disposition', 'failure', 'phase', 'revision'], 'outbox');
    if (record.kind !== SENDER_OUTBOX_KIND || Object.entries(identity).some(([key, value]) => record[key] !== value)) throw new ValidationRefusal('record_invalid', 'Outbox binding mismatch');
    requireSafeInteger(record.revision, 'outbox.revision', { min: 0 });
    if (!['queued', 'init', 'parent', 'bin', 'complete', 'prep', 'commit', 'adopted', 'held', 'discarded'].includes(record.phase)) throw new ValidationRefusal('record_invalid', 'Outbox phase invalid');
    requireSafeInteger(record.admissionOrder, 'outbox.admissionOrder', { min: 1 });
    requireString(record.admittedAt, 'outbox.admittedAt');
    const intent = assertExactObjectFields(record.intent, ['operationType', 'visibleEventType', 'payload', 'visibleTargetEventId', 'visibleTargetAttachmentId', 'parentClientEventId', 'attachment'], 'outbox.intent');
    const types = ['message.create', 'message.edit', 'message.delete', MESSAGE_HIDE_EVENT_TYPE, 'reaction.add', 'reaction.remove', 'poll.create', 'poll.vote', 'attachment.add', 'attachment.delete'];
    if (!types.includes(intent.visibleEventType) || (intent.operationType !== intent.visibleEventType && intent.operationType !== 'attachment.upload')) throw new ValidationRefusal('record_invalid', 'Outbox operation type mismatch');
    requirePlainObject(intent.payload, 'outbox.intent.payload');
    if (intent.visibleTargetEventId !== null) requireSafeInteger(intent.visibleTargetEventId, 'outbox.target', { min: 1 });
    for (const key of ['visibleTargetAttachmentId', 'parentClientEventId']) if (intent[key] !== null) requireString(intent[key], `outbox.intent.${key}`);
    if (intent.attachment !== null) requirePlainObject(intent.attachment, 'outbox.attachment');
    if (record.prepared !== null) {
        assertExactObjectFields(record.prepared, ['requestEvent', 'requestData', 'createdAt'], 'outbox.prepared');
        if (!['e2eeSendEncryptedRoomEvent', 'e2eeCompleteEncryptedRoomFileUpload', 'e2eeDeleteEncryptedRoomFileAttachment'].includes(record.prepared.requestEvent)) throw new ValidationRefusal('record_invalid', 'Outbox request type invalid');
        requirePlainObject(record.prepared.requestData, 'outbox.requestData');
        requireString(record.prepared.createdAt, 'outbox.prepared.createdAt');
    }
    if (!Array.isArray(record.provenUncommitted)) throw new ValidationRefusal('record_invalid', 'Outbox proofs invalid');
    for (const proof of record.provenUncommitted) requirePlainObject(proof, 'outbox.proof');
    if (record.upload !== null) {
        assertExactObjectFields(record.upload, ['uploadId', 'completionRequest', 'binaryStored'], 'outbox.upload');
        requireString(record.upload.uploadId, 'outbox.uploadId');
        if (typeof record.upload.binaryStored !== 'boolean') throw new ValidationRefusal('record_invalid', 'Outbox binary disposition invalid');
        if (record.upload.completionRequest !== null) requirePlainObject(record.upload.completionRequest, 'outbox.completionRequest');
    }
    if (!['pending', 'adopted', 'discarded'].includes(record.disposition)) throw new ValidationRefusal('record_invalid', 'Outbox disposition invalid');
    if (record.disposition === 'adopted') requirePlainObject(record.acceptedEvent, 'outbox.acceptedEvent');
    else if (record.acceptedEvent !== null) throw new ValidationRefusal('record_invalid', 'Unadopted outbox has accepted event');
    if (record.failure !== null) {
        assertExactObjectFields(record.failure, ['code', 'kind'], 'outbox.failure');
        requireString(record.failure.code, 'outbox.failure.code');
        if (!['transient', 'unconfirmed', 'refused', 'awaiting', 'policy', 'unresolvable'].includes(record.failure.kind)) throw new ValidationRefusal('record_invalid', 'Outbox failure kind invalid');
    }
    return record;
}

export const senderOutboxRecordKind = defineRecordKind({
    store: E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE, kind: SENDER_OUTBOX_KIND, version: 2,
    validate: record => {
        requirePlainObject(record, 'outbox');
        for (const field of ['serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId']) requireString(record[field], `outbox.${field}`);
        return assertOutboxRecord(record, outboxIdentity(record, record.roomId, record.clientEventId));
    }
});

export function readSenderOutboxRecord(record) {
    return readRecord(senderOutboxRecordKind, record);
}

export function outboxIdentity(scope, roomId, clientEventId) {
    return { serverProfileId: scope.serverProfileId, userId: scope.userId, deviceId: scope.deviceId, roomId, clientEventId };
}

export function outboxKey(identity) {
    return `${SENDER_OUTBOX_KIND}:${JSON.stringify(identity)}`;
}

export function outboxOrderKey(scope) {
    return `sender-outbox-admission-order:${JSON.stringify({ serverProfileId: scope.serverProfileId, userId: scope.userId })}`;
}

export function outboxRecordKey(identity, disposition) {
    if (disposition === 'pending') return outboxKey(identity);
    if (disposition === 'adopted') return `${SENDER_OUTBOX_ACCEPTED_PREFIX}${JSON.stringify(identity)}`;
    throw new TypeError('Outbox disposition has no record key');
}

export function outboxKeyPrefix(space, fields) {
    let prefix;
    if (space === 'unsent') prefix = `${SENDER_OUTBOX_KIND}:`;
    else if (space === 'accepted') prefix = SENDER_OUTBOX_ACCEPTED_PREFIX;
    else throw new TypeError('Invalid outbox space');
    const keys = Object.keys(fields);
    if (keys.length < 2 || keys.length > 4) throw new TypeError('Invalid outbox scope');
    if (keys.some((key, index) => key !== OUTBOX_IDENTITY_FIELDS[index])) throw new TypeError('Invalid outbox scope');
    if (keys.some(key => typeof fields[key] !== 'string' || fields[key].length === 0)) throw new TypeError('Invalid outbox scope');
    return `${prefix}${JSON.stringify(fields).slice(0, -1)},`;
}

export async function readAvailableOutboxRecords(context, recordKeys) {
    const records = [];
    for (const recordKey of recordKeys) {
        context.assertCurrent('before outbox record read');
        const [entry] = await readConversationCacheEntries(context.worker, [recordKey]);
        if (entry.status !== 'set-aside') records.push({ recordKey: entry.recordKey, record: entry.record });
    }
    return records;
}

async function archiveMigrationRefusal(context, recordKey, record, refusal) {
    context.assertCurrent('before migration refusal disposition');
    await context.worker.setAsideEncryptedConversationCacheRecord({ recordKey, record, reason: refusal.reason });
}

const migrationIdentityKind = defineRecordKind({
    store: E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE, kind: 'sender-outbox-migration-identity', version: 1,
    validate(recordKey) {
        const identity = requirePlainObject(parseRecordIdentity(recordKey.slice(recordKey.indexOf(':{') + 1)), 'sender custody identity');
        for (const field of ['serverProfileId', 'userId', 'deviceId', 'roomId']) requireString(identity[field], `sender custody identity.${field}`);
        if (!recordKey.startsWith(`${SENDER_CUSTODY_SCHEMA}:index:`)) requireString(identity.clientEventId, 'sender custody identity.clientEventId');
        return identity;
    }
});

function readMigrationIdentity(recordKey) {
    return readRecord(migrationIdentityKind, recordKey);
}

const migrationCustodyKind = defineRecordKind({
    store: E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE, kind: 'sender-outbox-migration-custody', version: 1,
    validate({ record, identity, proof, resolution }) {
        legacyValidator._assertSenderCustody(record, identity);
        if (proof) legacyValidator._assertSenderCustodyProof(proof, identity);
        if (resolution) {
            assertExactObjectFields(resolution, ['kind', 'schemaVersion', ...Object.keys(identity), 'event'], 'sender resolution');
            if (resolution.kind !== 'sender-application-resolution' || resolution.schemaVersion !== SENDER_CUSTODY_SCHEMA
                || Object.entries(identity).some(([field, value]) => resolution[field] !== value)) throw new ValidationRefusal('record_invalid', 'Sender resolution binding mismatch');
            const event = normalizeStoredEvent(resolution.event);
            for (const field of ['roomId', 'clientEventId', 'mlsMessage', 'authenticatedData']) {
                if (event[field] !== record.commitData[field]) throw new ValidationRefusal('record_invalid', 'Sender resolution event mismatch');
            }
        }
        return record;
    }
});

const migrationIndexKind = defineRecordKind({
    store: E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE, kind: 'sender-outbox-migration-index', version: 1,
    validate({ record, identity }) {
        assertExactObjectFields(record, ['kind', 'schemaVersion', ...Object.keys(identity), 'clientEventIds'], 'sender index');
        if (record.kind !== 'sender-application-custody-index' || record.schemaVersion !== SENDER_CUSTODY_SCHEMA
            || Object.entries(identity).some(([field, value]) => record[field] !== value)
            || !Array.isArray(record.clientEventIds) || new Set(record.clientEventIds).size !== record.clientEventIds.length
            || record.clientEventIds.some(id => typeof id !== 'string')) throw new ValidationRefusal('record_invalid', 'Sender index binding mismatch');
        return record;
    }
});

const migrationAttachmentKind = defineRecordKind({
    store: E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE, kind: 'sender-outbox-migration-attachment', version: 1,
    validate({ recordKey, record, event, decodeCacheRecord }) {
        const application = decodeCacheRecord(record, 'attachment history migration');
        if (application === null || recordKey !== `${DECRYPTED_EVENT_CACHE_SCHEMA_VERSION}:${event.roomId}:${event.eventId}`
            || record.roomId !== event.roomId || application.visibleEventType !== event.visibleEventType) throw new ValidationRefusal('record_invalid', 'Attachment cache binding mismatch');
        return application;
    }
});

export async function migrateSenderOutbox(scope, context, decodeCacheRecord) {
    const binding = { serverProfileId: scope.serverProfileId, userId: scope.userId, deviceId: scope.deviceId };
    const markerKey = `sender-outbox-owner-migrated:${JSON.stringify(binding)}`;
    context.assertCurrent('before outbox migration');
    const marker = await readAvailableOutboxRecords(context, [markerKey]);
    if (marker[0]?.record) return marker[0].record;
    const listed = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: `${SENDER_CUSTODY_SCHEMA}:` });
    const entries = await readAvailableOutboxRecords(context, listed.recordKeys);
    const byKey = new Map(entries.map(entry => [entry.recordKey, entry.record]));
    const records = [];
    const migrated = new Set();
    const setAside = new Set();
    const custodyOrder = [];
    let order = 0;
    for (const { recordKey, record } of entries) {
        const validation = readMigrationIdentity(recordKey);
        if (validation.status === 'refused') {
            await archiveMigrationRefusal(context, recordKey, record, validation.refusal);
            setAside.add(recordKey);
            continue;
        }
        const identity = validation.record;
        if (Object.entries(binding).some(([field, value]) => identity[field] !== value)) continue;
        if (!recordKey.startsWith(`${SENDER_CUSTODY_SCHEMA}:custody:`)) continue;
        const proofKey = `${SENDER_CUSTODY_SCHEMA}:proven-uncommitted:${JSON.stringify(identity)}`;
        const resolutionKey = `${SENDER_CUSTODY_SCHEMA}:resolution:${JSON.stringify(identity)}`;
        const proof = byKey.get(proofKey);
        const resolution = byKey.get(resolutionKey);
        const custody = readRecord(migrationCustodyKind, { record, identity, proof, resolution });
        if (custody.status === 'refused') {
            for (const key of [recordKey, proofKey, resolutionKey]) {
                if (byKey.has(key)) {
                    await archiveMigrationRefusal(context, key, byKey.get(key), custody.refusal);
                    setAside.add(key);
                }
            }
            continue;
        }
        {
            const intent = { operationType: record.intent.visibleEventType, visibleEventType: record.intent.visibleEventType,
                payload: record.intent.payload, visibleTargetEventId: record.intent.visibleTargetEventId,
                visibleTargetAttachmentId: record.intent.visibleTargetAttachmentId, parentClientEventId: null, attachment: null };
            records.push({ recordKey: outboxRecordKey(identity, resolution ? 'adopted' : 'pending'), record: { kind: SENDER_OUTBOX_KIND, ...identity,
                phase: resolution ? 'adopted' : 'commit', revision: 0, admissionOrder: ++order, admittedAt: record.createdAt, intent,
                prepared: { requestEvent: 'e2eeSendEncryptedRoomEvent', requestData: record.commitData, createdAt: record.createdAt },
                provenUncommitted: proof ? [proof.commitData] : [], upload: null,
                acceptedEvent: resolution ? resolution.event : null, disposition: resolution ? 'adopted' : 'pending', failure: null } });
            migrated.add(recordKey);
            if (proof) migrated.add(proofKey);
            if (resolution) migrated.add(resolutionKey);
        }
    }
    for (const { recordKey, record } of entries) {
        if (migrated.has(recordKey) || setAside.has(recordKey)) continue;
        const validation = readMigrationIdentity(recordKey);
        if (validation.status === 'refused') {
            await archiveMigrationRefusal(context, recordKey, record, validation.refusal);
            setAside.add(recordKey);
            continue;
        }
        const identity = validation.record;
        if (Object.entries(binding).some(([field, value]) => identity[field] !== value)) continue;
        if (recordKey.startsWith(`${SENDER_CUSTODY_SCHEMA}:index:`)) {
            const index = readRecord(migrationIndexKind, { record, identity });
            if (index.status === 'refused') {
                await archiveMigrationRefusal(context, recordKey, record, index.refusal);
                setAside.add(recordKey);
                continue;
            }
            {
                for (const clientEventId of record.clientEventIds) {
                    const itemIdentity = { ...identity, clientEventId };
                    const entry = records.find(row => [outboxKey(itemIdentity), outboxRecordKey(itemIdentity, 'adopted')].includes(row.recordKey));
                    if (entry) custodyOrder.push(entry.recordKey);
                }
                migrated.add(recordKey);
            }
        } else {
            await archiveMigrationRefusal(context, recordKey, record, new ValidationRefusal('dependency_unavailable', 'Sender custody is unavailable'));
            setAside.add(recordKey);
        }
    }
    const orderedRecords = new Map(records.map(entry => [entry.recordKey, entry]));
    order = 0;
    for (const key of custodyOrder) {
        orderedRecords.get(key).record.admissionOrder = ++order;
        orderedRecords.delete(key);
    }
    for (const entry of orderedRecords.values()) entry.record.admissionOrder = ++order;
    const cached = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: `${DECRYPTED_EVENT_CACHE_SCHEMA_VERSION}:` });
    const cacheEntries = await readAvailableOutboxRecords(context, cached.recordKeys);
    const existing = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: `${SENDER_OUTBOX_KIND}:` });
    const existingRows = await readAvailableOutboxRecords(context, existing.recordKeys.filter(key => !key.startsWith(`${SENDER_OUTBOX_KIND}:bytes:`)));
    const existingKeys = new Set(existing.recordKeys);
    for (let index = records.length - 1; index >= 0; index -= 1) {
        const record = records[index].record;
        const identity = outboxIdentity(record, record.roomId, record.clientEventId);
        if (existingKeys.has(outboxKey(identity)) || existingKeys.has(outboxRecordKey(identity, 'adopted'))) records.splice(index, 1);
    }
    order = existingRows.reduce((max, { record }) => Math.max(max, record?.admissionOrder ?? 0), 0);
    for (const entry of [...records].sort((left, right) => left.record.admissionOrder - right.record.admissionOrder)) {
        entry.record.admissionOrder = ++order;
    }
    const adoptedKeys = new Set([...existing.recordKeys, ...records.map(entry => entry.recordKey)]);
    for (const { recordKey, record } of cacheEntries) {
        const event = record?.event;
        if (!event || event.serverProfileId !== scope.serverProfileId || event.senderUserId !== scope.userId
            || event.senderDeviceId !== scope.deviceId || !['attachment.add', 'attachment.delete'].includes(event.visibleEventType)) continue;
        const cachedRecord = readRecord(migrationAttachmentKind, { recordKey, record, event, decodeCacheRecord });
        if (cachedRecord.status === 'refused') {
            await archiveMigrationRefusal(context, recordKey, record, cachedRecord.refusal);
            continue;
        }
        const application = cachedRecord.record;
        {
            const identity = outboxIdentity(scope, event.roomId, event.clientEventId);
            const key = outboxRecordKey(identity, 'adopted');
            if (adoptedKeys.has(key) || adoptedKeys.has(outboxKey(identity))) continue;
            records.push({ recordKey: key, record: { kind: SENDER_OUTBOX_KIND, ...identity,
                phase: 'adopted', revision: 0, admissionOrder: ++order, admittedAt: event.createdAt,
                intent: { operationType: event.visibleEventType, visibleEventType: event.visibleEventType,
                    payload: application.payload, visibleTargetEventId: event.visibleTargetEventId,
                    visibleTargetAttachmentId: event.visibleTargetAttachmentId, parentClientEventId: null, attachment: null },
                prepared: null, provenUncommitted: [], upload: null, acceptedEvent: application.event,
                disposition: 'adopted', failure: null } });
            adoptedKeys.add(key);
        }
    }
    const orderKey = outboxOrderKey(scope);
    const [orderEntry] = await readAvailableOutboxRecords(context, [orderKey]);
    context.assertCurrent('after outbox migration order read');
    const orderMark = orderEntry?.record ? [{ recordKey: orderKey, record: { admissionOrder: Math.max(orderEntry.record.admissionOrder, order) } }] : [];
    const markerRecord = { kind: 'sender-outbox-migrated', ...binding };
    context.assertCurrent('before outbox migration write');
    await context.worker.writeEncryptedConversationCacheRecords({ records: [...records, ...orderMark,
        ...[...migrated].map(recordKey => ({ recordKey, record: null })), { recordKey: markerKey, record: markerRecord }] });
    context.assertCurrent('after outbox migration write');
    return markerRecord;
}

export async function splitAcceptedOutbox(scope, context) {
    const binding = { serverProfileId: scope.serverProfileId, userId: scope.userId };
    const markerKey = `${SENDER_OUTBOX_SPLIT_MARKER_PREFIX}${JSON.stringify(binding)}`;
    const marker = await readAvailableOutboxRecords(context, [markerKey]);
    context.assertCurrent('after outbox split marker read');
    if (marker[0]?.record) return marker[0].record;
    const listed = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: outboxKeyPrefix('unsent', binding) });
    const entries = await readAvailableOutboxRecords(context, listed.recordKeys);
    context.assertCurrent('after outbox split enumeration');
    const moves = [];
    for (const { recordKey, record } of entries) {
        if (record === null || readSenderOutboxRecord(record).status !== 'active' || record.disposition !== 'adopted') continue;
        const identity = outboxIdentity(record, record.roomId, record.clientEventId);
        if (recordKey !== outboxKey(identity)) continue;
        const acceptedKey = outboxRecordKey(identity, 'adopted');
        const existing = await readAvailableOutboxRecords(context, [acceptedKey]);
        context.assertCurrent('after outbox split collision read');
        if (existing[0]?.record) throw Object.assign(new Error(`Outbox split collision: ${recordKey} ${acceptedKey}`), { code: 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED' });
        moves.push({ recordKey: acceptedKey, record }, { recordKey, record: null });
    }
    const markerRecord = { kind: 'sender-outbox-accepted-split', ...binding };
    for (let offset = 0; offset < Math.max(moves.length, 1); offset += 512) {
        const records = moves.slice(offset, offset + 512);
        if (offset + 512 >= moves.length) records.push({ recordKey: markerKey, record: markerRecord });
        context.assertCurrent('before outbox split write');
        await context.worker.writeEncryptedConversationCacheRecords({ records });
        context.assertCurrent('after outbox split write');
    }
    return markerRecord;
}

export const SENDER_OUTBOX_CHUNK_MARKER_PREFIX = 'sender-outbox-bytes-chunked:';

export function isLegacyOutboxBytesKey(recordKey) {
    return recordKey.startsWith(`${SENDER_OUTBOX_KIND}:bytes:`) && recordKey.endsWith('}');
}

export function outboxChunkKey(identity, chunkIndex) {
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= ROOM_UPLOAD_MAX_CHUNKS) throw new TypeError('Invalid outbox chunk index');
    return `${SENDER_OUTBOX_KIND}:bytes:${JSON.stringify(identity)}:${chunkIndex}`;
}

export function outboxChunkKeys(record) {
    if (record.intent.attachment === null) return [];
    const size = requireSafeInteger(record.intent.attachment.ciphertextSize, 'outbox ciphertext size', { min: 1 });
    const count = Math.ceil(size / ROOM_UPLOAD_CHUNK_BYTES);
    const identity = outboxIdentity(record, record.roomId, record.clientEventId);
    return Array.from({ length: count }, (_value, index) => outboxChunkKey(identity, index));
}

function chunkIdentity(recordKey) {
    const prefix = `${SENDER_OUTBOX_KIND}:bytes:`;
    if (!recordKey.startsWith(prefix)) throw new ValidationRefusal('record_invalid', 'Outbox chunk prefix is invalid');
    const end = recordKey.lastIndexOf('}:');
    const identity = parseRecordIdentity(recordKey.slice(prefix.length, end + 1));
    assertExactObjectFields(identity, OUTBOX_IDENTITY_FIELDS, 'outbox chunk identity');
    for (const field of OUTBOX_IDENTITY_FIELDS) requireString(identity[field], `outbox chunk ${field}`);
    const chunkIndex = Number(recordKey.slice(end + 2));
    if (outboxChunkKey(identity, chunkIndex) !== recordKey) throw new ValidationRefusal('record_invalid', 'Outbox chunk key is invalid');
    return identity;
}

export async function chunkOutboxBytes(scope, context) {
    const binding = { serverProfileId: scope.serverProfileId, userId: scope.userId };
    const markerKey = `${SENDER_OUTBOX_CHUNK_MARKER_PREFIX}${JSON.stringify(binding)}`;
    const marker = await readAvailableOutboxRecords(context, [markerKey]);
    context.assertCurrent('after outbox chunk marker read');
    if (marker[0]?.record) return marker[0].record;
    const prefix = `${SENDER_OUTBOX_KIND}:bytes:${JSON.stringify(binding).slice(0, -1)},`;
    const listed = await context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: prefix });
    context.assertCurrent('after legacy outbox byte key enumeration');
    for (const recordKey of listed.recordKeys) {
        const entries = await readAvailableOutboxRecords(context, [recordKey]);
        context.assertCurrent('after legacy outbox byte read');
        const saved = entries[0]?.record;
        if (!saved || !isLegacyOutboxBytesKey(recordKey)) continue;
        const identity = outboxIdentity(saved, saved.roomId, saved.clientEventId);
        const owner = await readAvailableOutboxRecords(context, [outboxKey(identity)]);
        context.assertCurrent('after legacy outbox byte owner read');
        if (owner.length > 0 && (owner[0].record === null || owner[0].record.disposition !== 'pending')) {
            await context.worker.writeEncryptedConversationCacheRecords({ records: [{ recordKey, record: null }] });
            context.assertCurrent('after retired outbox byte reclamation');
            continue;
        }
        let bytes;
        try {
            bytes = base64UrlDecode(saved.bytes, 'legacy outbox ciphertext');
            if (bytes.length < 1 || owner[0]?.record && bytes.length !== owner[0].record.intent.attachment?.ciphertextSize) throw new ValidationRefusal('record_invalid', 'Legacy outbox ciphertext size is invalid');
        } catch (error) {
            if (!(error instanceof ValidationRefusal) && error.name !== 'InvalidCharacterError') throw error;
            await archiveMigrationRefusal(context, recordKey, saved, new ValidationRefusal('record_invalid', 'Legacy outbox ciphertext is invalid and has been kept'));
            continue;
        }
        const records = [];
        for (let index = 0; index * ROOM_UPLOAD_CHUNK_BYTES < bytes.length; index++) {
            const key = outboxChunkKey(identity, index);
            const value = base64UrlEncode(bytes.subarray(index * ROOM_UPLOAD_CHUNK_BYTES, (index + 1) * ROOM_UPLOAD_CHUNK_BYTES));
            const previous = await readAvailableOutboxRecords(context, [key]);
            context.assertCurrent('after outbox chunk collision check');
            if (previous.length === 0 || previous[0]?.record && previous[0].record.bytes !== value) throw Object.assign(new Error('Outbox chunk migration has conflicting ciphertext; both copies are kept'), { code: 'E2EE_SENDER_CUSTODY_INTEGRITY_FAILED' });
            records.push({ recordKey: key, record: { kind: `${SENDER_OUTBOX_KIND}:bytes`, ...identity, chunkIndex: index, bytes: value } });
        }
        records.push({ recordKey, record: null });
        context.assertCurrent('before outbox byte chunk migration write');
        await context.worker.writeEncryptedConversationCacheRecords({ records });
        context.assertCurrent('after outbox byte chunk migration write');
    }
    const record = { kind: 'sender-outbox-bytes-chunked', ...binding };
    await context.worker.writeEncryptedConversationCacheRecords({ records: [{ recordKey: markerKey, record }] });
    context.assertCurrent('after outbox chunk migration marker');
    return record;
}

export async function reclaimOrphanOutboxChunks(scope, context) {
    const binding = { serverProfileId: scope.serverProfileId, userId: scope.userId };
    const [chunks, owners] = await Promise.all([
        context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: `${SENDER_OUTBOX_KIND}:bytes:${JSON.stringify(binding).slice(0, -1)},` }),
        context.worker.listEncryptedConversationCacheRecordKeys({ keyPrefix: outboxKeyPrefix('unsent', binding) })
    ]);
    context.assertCurrent('after outbox orphan key enumeration');
    const live = new Set(owners.recordKeys), missingOwners = new Map();
    const deletions = [];
    for (const recordKey of chunks.recordKeys) {
        if (isLegacyOutboxBytesKey(recordKey)) continue;
        let identity;
        try { identity = chunkIdentity(recordKey); }
        catch (error) {
            if (!(error instanceof ValidationRefusal) && !(error instanceof TypeError)) throw error;
            await readAvailableOutboxRecords(context, [recordKey]);
            context.assertCurrent('after malformed outbox chunk disposition', error);
            continue;
        }
        const ownerKey = outboxKey(identity);
        if (live.has(ownerKey)) continue;
        if (!missingOwners.has(ownerKey)) {
            const owner = await readAvailableOutboxRecords(context, [ownerKey]);
            context.assertCurrent('after missing outbox owner presence check');
            missingOwners.set(ownerKey, owner.length > 0 && owner[0].record === null);
        }
        if (missingOwners.get(ownerKey)) deletions.push({ recordKey, record: null });
        if (deletions.length >= 512) {
            await context.worker.writeEncryptedConversationCacheRecords({ records: deletions.splice(0) });
            context.assertCurrent('after outbox orphan chunk reclamation');
        }
    }
    if (deletions.length) await context.worker.writeEncryptedConversationCacheRecords({ records: deletions });
    context.assertCurrent('after outbox orphan pass');
}

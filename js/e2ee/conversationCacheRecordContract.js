import { SENDER_OUTBOX_KIND, SENDER_OUTBOX_ACCEPTED_PREFIX, SENDER_OUTBOX_SPLIT_MARKER_PREFIX, SENDER_OUTBOX_CHUNK_MARKER_PREFIX, isLegacyOutboxBytesKey, outboxChunkKey, assertOutboxRecord, outboxIdentity, outboxKey, outboxRecordKey } from './conversationCrypto/senderOutboxMigration.js';
import { E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE } from './e2eeStorageSchema.js';
import {
    APPLICATION_EVENT_PLAINTEXT_VERSION, APPLICATION_AUTHENTICATED_DATA_FIELDS, canonicalBase64UrlJson,
    DECRYPTED_EVENT_CACHE_KIND,
    DECRYPTED_EVENT_CACHE_SCHEMA_VERSION,
    DECRYPTED_PROTOCOL_CONTROL_CACHE_KIND,
    DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION,
    E2EE_PROTOCOL, E2EE_CIPHERSUITE, E2EE_MLS_PROTOCOL_VERSION,
    ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS, NOTICE_SENDER_DISPLAY_NAME_MAX_LENGTH, NOTICE_DISPLAY_NAME_FORBIDDEN_PATTERN
} from './conversationCrypto/contracts.js';
import { inspectChatDtoStructure } from '../../shared/chatDtoContract.mjs';

export const RETAINED_HISTORY_UNAVAILABLE_PREFIX = 'retained-history-unavailable-v1:';

export const RAW_DECRYPT_RECEIPT_VERSION = 'speakeasy-e2ee-raw-decrypt-receipt-v1';

export function registerConversationCacheRecordKinds({ defineRecordKind, readRecord, ValidationRefusal }) {
    const senderSchema = 'speakeasy-sender-application-custody-v1';
    const markerVersion = 'speakeasy-room-mls-verified-current-marker-v1';
    const eventFields = ['eventId', 'serverProfileId', 'roomId', 'mlsGroupId', 'groupSequence', 'epoch',
        'eventKind', 'visibleEventType', 'visibleTargetEventId', 'visibleTargetAttachmentId', 'retractedAt',
        'retractedBy', 'senderUserId', 'senderDeviceId', 'recipientDeviceId', 'clientEventId', 'mlsMessage',
        'authenticatedData', 'roomAdmissionAuthorization', 'ownerRoleTransitionSignature',
        'ownerRoleTransitionSignerCertificateChain', 'replayPreparedContext', 'createdAt'];
    const commitFields = ['protocol', 'serverProfileId', 'ciphersuite', 'mlsProtocolVersion', 'roomId',
        'mlsGroupId', 'groupSequence', 'epoch', 'eventKind', 'visibleEventType', 'visibleTargetEventId',
        'visibleTargetAttachmentId', 'senderDeviceId', 'recipientDeviceId', 'clientEventId', 'reservationId',
        'mlsMessage', 'authenticatedData'];

    function insist(condition) {
        if (!condition) throw new ValidationRefusal('record_invalid', 'Stored conversation record is invalid');
    }
    function object(value) {
        insist(value !== null && typeof value === 'object' && !Array.isArray(value)
            && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
    }
    function exact(value, fields) {
        object(value);
        insist(Object.keys(value).sort().join(',') === [...fields].sort().join(','));
    }
    function text(value) { insist(typeof value === 'string' && value.trim().length > 0); }
    function integer(value, min = 0) { insist(Number.isSafeInteger(value) && value >= min); }
    function nullableText(value) { if (value !== null) text(value); }
    function clock(value) {
        if (value === null) return;
        exact(value, ['epoch', 'own', 'seen']);
        integer(value.epoch);
        integer(value.own, 1);
        object(value.seen);
        for (const entry of Object.values(value.seen)) {
            exact(entry, ['e', 'c', 'at']);
            integer(entry.e);
            integer(entry.c, 1);
            integer(entry.at);
        }
    }
    function event(value) {
        exact(value, eventFields);
        for (const field of ['serverProfileId', 'roomId', 'mlsGroupId', 'eventKind', 'senderUserId',
            'senderDeviceId', 'clientEventId', 'authenticatedData', 'createdAt']) text(value[field]);
        integer(value.eventId, 1);
        integer(value.groupSequence, 1);
        integer(value.epoch);
        for (const field of ['visibleEventType', 'visibleTargetAttachmentId', 'retractedAt', 'retractedBy',
            'recipientDeviceId']) nullableText(value[field]);
        if (value.visibleTargetEventId !== null) integer(value.visibleTargetEventId, 1);
        insist((value.retractedAt === null) === (value.retractedBy === null));
        if (value.retractedAt === null) text(value.mlsMessage);
        if (value.eventKind === 'mls_commit') {
            if (value.roomAdmissionAuthorization !== null) object(value.roomAdmissionAuthorization);
        } else insist(value.roomAdmissionAuthorization === null);
        if (value.eventKind === 'owner_role_transition') {
            text(value.ownerRoleTransitionSignature);
            insist(Array.isArray(value.ownerRoleTransitionSignerCertificateChain));
            value.ownerRoleTransitionSignerCertificateChain.forEach(object);
        } else insist(value.ownerRoleTransitionSignature === null && value.ownerRoleTransitionSignerCertificateChain === null);
        object(value.replayPreparedContext);
        object(value.replayPreparedContext.identityAuthority);
    }
    function commit(value) {
        exact(value, commitFields);
        insist(value.protocol === E2EE_PROTOCOL && value.ciphersuite === E2EE_CIPHERSUITE
            && value.mlsProtocolVersion === E2EE_MLS_PROTOCOL_VERSION && value.eventKind === 'application');
        for (const field of ['serverProfileId', 'roomId', 'mlsGroupId', 'senderDeviceId', 'clientEventId',
            'reservationId', 'mlsMessage', 'authenticatedData', 'visibleEventType']) text(value[field]);
        integer(value.groupSequence, 1);
        integer(value.epoch);
        if (value.visibleTargetEventId !== null) integer(value.visibleTargetEventId, 1);
        nullableText(value.visibleTargetAttachmentId);
        nullableText(value.recipientDeviceId);
    }
    function applicationRecord({ recordKey, record }) {
        exact(record, ['kind', 'schemaVersion', 'roomId', 'event', 'visibleEventType', 'clock', 'payload']);
        insist(record.kind === DECRYPTED_EVENT_CACHE_KIND && record.schemaVersion === DECRYPTED_EVENT_CACHE_SCHEMA_VERSION);
        event(record.event);
        text(record.visibleEventType);
        clock(record.clock);
        object(record.payload);
        insist(inspectChatDtoStructure(record.payload).accepted);
        insist(record.roomId === record.event.roomId
            && recordKey === `${record.schemaVersion}:${record.roomId}:${record.event.eventId}`);
        return record;
    }
    function controlRecord({ recordKey, record }) {
        exact(record, ['kind', 'schemaVersion', 'roomId', 'event', 'reason', 'visibleNotice', 'payload']);
        insist(record.kind === DECRYPTED_PROTOCOL_CONTROL_CACHE_KIND && record.schemaVersion === DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION);
        event(record.event);
        text(record.reason);
        text(record.visibleNotice);
        exact(record.payload, ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS);
        for (const field of ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS) {
            if (field === 'userIdentityGeneration') integer(record.payload[field], 1);
            else text(record.payload[field]);
        }
        insist(record.payload.senderDisplayName.length <= NOTICE_SENDER_DISPLAY_NAME_MAX_LENGTH
            && !NOTICE_DISPLAY_NAME_FORBIDDEN_PATTERN.test(record.payload.senderDisplayName));
        insist(record.roomId === record.event.roomId
            && recordKey === `${record.schemaVersion}:${record.roomId}:${record.event.eventId}`);
        return record;
    }
    function senderRecord(type, { recordKey, record }) {
        const identityFields = ['serverProfileId', 'userId', 'deviceId', 'roomId', ...(type === 'index' ? [] : ['clientEventId'])];
        const bodyFields = { custody: ['createdAt', 'intent', 'application', 'commitData'],
            index: ['clientEventIds'], resolution: ['event'], 'proven-uncommitted': ['commitData'] }[type];
        exact(record, ['kind', 'schemaVersion', ...identityFields, ...bodyFields]);
        const kind = { custody: 'sender-application-custody', index: 'sender-application-custody-index',
            resolution: 'sender-application-resolution', 'proven-uncommitted': 'sender-application-proven-uncommitted' }[type];
        insist(record.kind === kind && record.schemaVersion === senderSchema);
        const identity = Object.fromEntries(identityFields.map(field => { text(record[field]); return [field, record[field]]; }));
        insist(recordKey === `${senderSchema}:${type}:${JSON.stringify(identity)}`);
        if (type === 'index') {
            insist(Array.isArray(record.clientEventIds));
            record.clientEventIds.forEach(text);
            insist(new Set(record.clientEventIds).size === record.clientEventIds.length);
        } else if (type === 'resolution') {
            event(record.event);
            insist(record.event.roomId === record.roomId && record.event.clientEventId === record.clientEventId);
        } else {
            commit(record.commitData);
            for (const field of ['serverProfileId', 'roomId', 'clientEventId']) insist(record.commitData[field] === record[field]);
            insist(record.commitData.senderDeviceId === record.deviceId);
            if (type === 'custody') {
                text(record.createdAt);
                exact(record.intent, ['visibleEventType', 'visibleTargetEventId', 'visibleTargetAttachmentId', 'recipientDeviceId', 'payload']);
                exact(record.application, ['version', 'visibleEventType', 'clock', 'payload']);
                insist(record.application.version === APPLICATION_EVENT_PLAINTEXT_VERSION);
                clock(record.application.clock);
                object(record.application.payload);
                insist(inspectChatDtoStructure(record.application.payload).accepted);
                insist(JSON.stringify(record.application.payload) === JSON.stringify(record.intent.payload));
                for (const field of ['visibleEventType', 'visibleTargetEventId', 'visibleTargetAttachmentId', 'recipientDeviceId']) {
                    insist(record.intent[field] === record.commitData[field]);
                }
                insist(record.application.visibleEventType === record.intent.visibleEventType);
                insist(record.application.clock === null || record.application.clock.epoch === record.commitData.epoch);
                const encoded = record.commitData.authenticatedData;
                insist(/^[A-Za-z0-9_-]+$/.test(encoded) && encoded.length % 4 !== 1);
                const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')
                    .padEnd(Math.ceil(encoded.length / 4) * 4, '=')), char => char.charCodeAt(0));
                let aad;
                try { aad = JSON.parse(new TextDecoder().decode(bytes)); }
                catch (error) {
                    if (!(error instanceof SyntaxError)) throw error;
                    throw new ValidationRefusal('record_invalid', 'Stored sender authentication data is invalid');
                }
                exact(aad, APPLICATION_AUTHENTICATED_DATA_FIELDS);
                insist(aad.senderUserId === record.userId && aad.createdAt === record.createdAt);
                for (const field of APPLICATION_AUTHENTICATED_DATA_FIELDS) {
                    if (!['senderUserId', 'createdAt'].includes(field)) insist(aad[field] === record.commitData[field]);
                }
                insist(canonicalBase64UrlJson(aad, APPLICATION_AUTHENTICATED_DATA_FIELDS) === encoded);
            }
        }
        return record;
    }
    function markerRecord({ recordKey, record }) {
        exact(record, ['recordVersion', 'roomId', 'mlsGroupId', 'epoch', 'externalJoinId', 'verifiedAt']);
        insist(record.recordVersion === markerVersion);
        for (const field of ['roomId', 'mlsGroupId', 'externalJoinId', 'verifiedAt']) text(record[field]);
        integer(record.epoch);
        insist(recordKey === `room-mls-verified-current:v1:${record.roomId}`);
        return record;
    }
    function receiptRecord({ recordKey, record }) {
        exact(record, ['version', 'roomId', 'eventId', 'requestDigest', 'decrypted']);
        if (record.version !== RAW_DECRYPT_RECEIPT_VERSION) {
            throw new ValidationRefusal('record_invalid', 'Stored decrypt receipt version is invalid');
        }
        text(record.roomId);
        text(record.eventId);
        text(record.requestDigest);
        exact(record.decrypted, ['epoch', 'mlsGroupId', 'plaintextJson']);
        integer(record.decrypted.epoch);
        text(record.decrypted.mlsGroupId);
        text(record.decrypted.plaintextJson);
        insist(recordKey === `mls-raw-decrypt-receipt:${encodeURIComponent(record.roomId)}:${encodeURIComponent(record.eventId)}`);
        return record;
    }

    function unavailableHistoryRecord({ recordKey, record }) {
        exact(record, ['roomId', 'serverProfileId', 'eventId', 'mlsGroupId', 'epoch', 'groupSequence', 'eventKind', 'code']);
        for (const field of ['roomId', 'serverProfileId', 'eventId', 'mlsGroupId', 'code']) text(record[field]);
        insist(/^[1-9][0-9]*$/.test(record.eventId));
        integer(Number(record.eventId), 1);
        integer(record.epoch);
        integer(record.groupSequence, 1);
        insist(['application', 'mls_commit'].includes(record.eventKind));
        insist(recordKey === RETAINED_HISTORY_UNAVAILABLE_PREFIX + [record.roomId, record.mlsGroupId, record.eventId].join(':'));
        return record;
    }

    function outboxRecord({ recordKey, record }) {
        object(record);
        for (const field of ['serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId']) text(record[field]);
        assertOutboxRecord(record, outboxIdentity(record, record.roomId, record.clientEventId));
        insist(recordKey === outboxKey(outboxIdentity(record, record.roomId, record.clientEventId)));
        return record;
    }
    function legacyOutboxBytesRecord({ recordKey, record }) {
        exact(record, ['kind', 'serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId', 'bytes']);
        for (const field of ['serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId', 'bytes']) text(record[field]);
        insist(record.kind === `${SENDER_OUTBOX_KIND}:bytes`
            && recordKey === `${SENDER_OUTBOX_KIND}:bytes:${JSON.stringify(outboxIdentity(record, record.roomId, record.clientEventId))}`);
        return record;
    }
    function outboxBytesRecord({ recordKey, record }) {
        exact(record, ['kind', 'serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId', 'chunkIndex', 'bytes']);
        for (const field of ['serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId', 'bytes']) text(record[field]);
        integer(record.chunkIndex);
        insist(record.kind === `${SENDER_OUTBOX_KIND}:bytes`
            && recordKey === outboxChunkKey(outboxIdentity(record, record.roomId, record.clientEventId), record.chunkIndex));
        return record;
    }
    function outboxChunkMarkerRecord({ recordKey, record }) {
        exact(record, ['kind', 'serverProfileId', 'userId']);
        text(record.serverProfileId);
        text(record.userId);
        insist(record.kind === 'sender-outbox-bytes-chunked');
        insist(recordKey === `${SENDER_OUTBOX_CHUNK_MARKER_PREFIX}${JSON.stringify({ serverProfileId: record.serverProfileId, userId: record.userId })}`);
        return record;
    }
    function outboxAcceptedRecord({ recordKey, record }) {
        object(record);
        for (const field of ['serverProfileId', 'userId', 'deviceId', 'roomId', 'clientEventId']) text(record[field]);
        const identity = outboxIdentity(record, record.roomId, record.clientEventId);
        assertOutboxRecord(record, identity);
        insist(record.disposition === 'adopted' && recordKey === outboxRecordKey(identity, 'adopted'));
        return record;
    }
    function outboxSplitMarkerRecord({ recordKey, record }) {
        exact(record, ['kind', 'serverProfileId', 'userId']);
        text(record.serverProfileId);
        text(record.userId);
        insist(record.kind === 'sender-outbox-accepted-split');
        insist(recordKey === `${SENDER_OUTBOX_SPLIT_MARKER_PREFIX}${JSON.stringify({ serverProfileId: record.serverProfileId, userId: record.userId })}`);
        return record;
    }
    function outboxMigrationRecord({ recordKey, record }) {
        exact(record, ['kind', 'serverProfileId', 'userId', 'deviceId']);
        for (const field of ['serverProfileId', 'userId', 'deviceId']) text(record[field]);
        insist(record.kind === 'sender-outbox-migrated');
        insist(recordKey === `sender-outbox-owner-migrated:${JSON.stringify({
            serverProfileId: record.serverProfileId, userId: record.userId, deviceId: record.deviceId })}`);
        return record;
    }
    function outboxDeviceAdoptionRecord({ recordKey, record }) {
        exact(record, ['kind', 'serverProfileId', 'userId', 'deviceId']);
        for (const field of ['serverProfileId', 'userId', 'deviceId']) text(record[field]);
        insist(record.kind === 'sender-outbox-device-adoption');
        insist(recordKey === `sender-outbox-device-adoption:${JSON.stringify({
            serverProfileId: record.serverProfileId, userId: record.userId })}`);
        return record;
    }
    function outboxOrderRecord({ recordKey, record }) {
        exact(record, ['admissionOrder']);
        integer(record.admissionOrder);
        let identity;
        try { identity = JSON.parse(recordKey.slice('sender-outbox-admission-order:'.length)); }
        catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            throw new ValidationRefusal('record_invalid', 'Stored outbox order identity is invalid');
        }
        exact(identity, ['serverProfileId', 'userId']);
        text(identity.serverProfileId);
        text(identity.userId);
        return record;
    }
    function rootSuccessor(value) {
        exact(value, ['userId', 'rootGeneration', 'rootPublicKey', 'rootTrusted', 'kind', 'rootFingerprint']);
        text(value.userId);
        integer(value.rootGeneration, 1);
        text(value.rootPublicKey);
        text(value.rootFingerprint);
        insist(typeof value.rootTrusted === 'boolean' && ['own-account', 'acceptable', 'pending'].includes(value.kind));
    }
    function rootDisclosureRecord({ recordKey, record }) {
        const suffix = recordKey.slice('root-change-disclosure:'.length);
        const split = suffix.indexOf(']:');
        insist(split > 0);
        const identityText = suffix.slice(split + 2);
        const isIntent = identityText.startsWith('intent:');
        let room;
        let identity;
        try {
            room = JSON.parse(suffix.slice(0, split + 1));
            identity = JSON.parse(isIntent ? identityText.slice('intent:'.length) : identityText);
        } catch { throw new ValidationRefusal('record_invalid', 'Stored identity change record key is invalid'); }
        insist(Array.isArray(room) && room.length === 2);
        room.forEach(text);
        if (isIntent) {
            exact(record, ['commit', 'successors', 'disposition']);
            exact(record.commit, ['id', 'epoch']);
            text(record.commit.id);
            integer(record.commit.epoch);
            insist(JSON.stringify(record.commit) === JSON.stringify(identity));
            insist(Array.isArray(record.successors) && record.successors.length > 0);
            for (const successor of record.successors) rootSuccessor(successor);
            insist(['pending', 'adopted', 'discharged'].includes(record.disposition));
        } else {
            exact(record, ['successor', 'current', 'order']);
            integer(record.order, 1);
            rootSuccessor(record.successor);
            insist(typeof record.current === 'boolean' && Array.isArray(identity) && identity.length === 3
                && identity[2] === record.successor.rootPublicKey && identity[0] === record.successor.userId && identity[1] === record.successor.rootGeneration);
        }
        return record;
    }
    function rootAccountRecord({ recordKey, record }) {
        exact(record, ['serverProfileId', 'userId', 'state']);
        text(record.serverProfileId);
        text(record.userId);
        exact(record.state, ['kind', 'claim', 'successor']);
        insist(['acceptable', 'own-account', 'pending', 'accepted', 'cancelled', 'superseded', 'refused'].includes(record.state.kind));
        if (record.state.successor !== null) rootSuccessor(record.state.successor);
        insist(!['acceptable', 'refused'].includes(record.state.kind) || record.state.claim !== null);
        if (record.state.successor !== null) insist(record.state.successor.userId === record.userId);
        if (record.state.claim !== null) {
            const claim = record.state.claim;
            object(claim);
            insist(['acceptable', 'refused'].includes(record.state.kind) && claim.userId === record.userId && claim.serverProfileId === record.serverProfileId);
            text(claim.claimedRootPublicKey);
            integer(claim.claimedRootGeneration, 1);
            text(claim.claimedRootFingerprint);
        }
        insist(record.state.successor !== null || record.state.claim !== null);
        if (recordKey.startsWith('root-change-identity:')) {
            const successor = record.state.successor;
            const claim = record.state.claim;
            insist(recordKey === `root-change-identity:${JSON.stringify([record.userId,
                successor?.rootPublicKey ?? claim.claimedRootPublicKey,
                successor?.rootGeneration ?? claim.claimedRootGeneration])}`);
        } else insist(recordKey === `root-change-account:${record.userId}`);
        return record;
    }
    const definitions = [
        ['root-change-disclosure:', 'root-change-disclosure', rootDisclosureRecord],
        ['root-change-account:', 'root-change-account', rootAccountRecord],
        ['root-change-identity:', 'root-change-identity', rootAccountRecord],
        [`${SENDER_OUTBOX_KIND}:bytes:`, 'sender-outbox-bytes', outboxBytesRecord, 3],
        [SENDER_OUTBOX_ACCEPTED_PREFIX, 'sender-outbox-accepted', outboxAcceptedRecord, 2],
        [`${SENDER_OUTBOX_KIND}:`, 'sender-outbox', outboxRecord, 2],
        ['sender-outbox-owner-migrated:', 'sender-outbox-migration', outboxMigrationRecord],
        ['sender-outbox-device-adoption:', 'sender-outbox-device-adoption', outboxDeviceAdoptionRecord],
        [SENDER_OUTBOX_CHUNK_MARKER_PREFIX, 'sender-outbox-bytes-chunked', outboxChunkMarkerRecord],
        [SENDER_OUTBOX_SPLIT_MARKER_PREFIX, 'sender-outbox-accepted-split', outboxSplitMarkerRecord],
        ['sender-outbox-admission-order:', 'sender-outbox-order', outboxOrderRecord],
        [DECRYPTED_EVENT_CACHE_SCHEMA_VERSION + ':', DECRYPTED_EVENT_CACHE_KIND, applicationRecord],
        [DECRYPTED_PROTOCOL_CONTROL_CACHE_SCHEMA_VERSION + ':', DECRYPTED_PROTOCOL_CONTROL_CACHE_KIND, controlRecord],
        ...['custody', 'index', 'resolution', 'proven-uncommitted'].map(type => [
            `${senderSchema}:${type}:`, `sender-${type}`, value => senderRecord(type, value)]),
        ['room-mls-verified-current:v1:', 'verified-current-marker', markerRecord],
        ['mls-raw-decrypt-receipt:', 'raw-decrypt-receipt', receiptRecord],
        [RETAINED_HISTORY_UNAVAILABLE_PREFIX, 'retained-history-unavailable', unavailableHistoryRecord]
    ].map(([prefix, kind, validate, version = 1]) => ({ prefix, definition: defineRecordKind({
        store: E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE, kind, version, validate
    }) }));

    const legacyBytesDefinition = defineRecordKind({ store: E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE,
        kind: 'sender-outbox-bytes-legacy', version: 2, validate: legacyOutboxBytesRecord });

    return function readConversationCacheRecord(recordKey, record) {
        const entry = definitions.find(({ prefix }) => recordKey.startsWith(prefix));
        insist(Boolean(entry));
        const outcome = readRecord(isLegacyOutboxBytesKey(recordKey) ? legacyBytesDefinition : entry.definition, { recordKey, record });
        if (outcome.status === 'refused') throw outcome.refusal;
        return outcome.record;
    };
}

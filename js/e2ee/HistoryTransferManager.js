import { DEVICE_IDENTITY_READY_EVENT } from './recoveryContracts.js';
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';
import { decodeBase64UrlJson } from './deviceIdentity/wireContracts.js';
import { normalizeDeviceCredential } from './mlsGroup/normalizers/group.js';
import { deviceCredentialSignaturePayload } from './mlsGroup/encoding.js';
import { HISTORY_TRANSFER_MAX_CHUNK_COUNT, HISTORY_TRANSFER_MAX_PARTITION_COUNT, HISTORY_TRANSFER_PROTOCOL, HISTORY_TRANSFER_SOURCE_REFUSAL_REASONS } from '../../shared/e2eeDeliveryContract.mjs';

export const HISTORY_TRANSFER_STATE_CHANGED_EVENT = 'e2ee-history-transfer-state-changed';
const ROOM_HISTORY_IMPORTED_EVENT = 'client-v2-room-history-imported';
const SOURCE = 'client-v2-e2ee-history-transfer-manager';
const DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT = 'e2ee-device-identity-replacement-begun';
const E2EE_PROTOCOL = 'speakeasy-e2ee-v1';
const E2EE_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';
const E2EE_MLS_PROTOCOL_VERSION = 'mls-1.0';
const HISTORY_TRANSFER_TARGET_CHUNK_BYTES = 16 * 1024;
const HISTORY_TRANSFER_MAX_RECORDS = 1000;
const HISTORY_TRANSFER_MAX_TRANSFER_RECORDS = HISTORY_TRANSFER_MAX_RECORDS * HISTORY_TRANSFER_MAX_PARTITION_COUNT;
const HISTORY_TRANSFER_PARTITION_PLAINTEXT_BYTES = HISTORY_TRANSFER_TARGET_CHUNK_BYTES * HISTORY_TRANSFER_MAX_CHUNK_COUNT;
export const HISTORY_TRANSFER_LIMITS = Object.freeze({ records: HISTORY_TRANSFER_MAX_TRANSFER_RECORDS, bytes: HISTORY_TRANSFER_PARTITION_PLAINTEXT_BYTES * HISTORY_TRANSFER_MAX_PARTITION_COUNT, recordBytes: HISTORY_TRANSFER_PARTITION_PLAINTEXT_BYTES });
export const HISTORY_TRANSFER_FINISHED_APPROVER_STATES = Object.freeze(['sent', 'declined', 'too-large', 'record-too-large']);

const RESPONSE_EVENTS = Object.freeze({
    requestCreated: 'e2eeRoomHistoryTransferRequestCreated',
    requestsListed: 'e2eeRoomHistoryTransferRequests',
    grantSubmitted: 'e2eeRoomHistoryTransferGrantSubmitted',
    grantsListed: 'e2eeRoomHistoryTransferGrants',
    requestRejected: 'e2eeRoomHistoryTransferRequestRejected'
});

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requirePlainObject(value, fieldName) {
    if (!isPlainObject(value)) {
        throw new Error(`[HistoryTransferManager] ${fieldName} must be an object`);
    }
    return value;
}

function requireString(value, fieldName) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`[HistoryTransferManager] ${fieldName} is required`);
    }
    return normalized;
}

function requireNullableString(value, fieldName) {
    if (value === null || value === undefined) {
        return null;
    }
    return requireString(value, fieldName);
}

function requireSafeInteger(value, fieldName, { min = 0 } = {}) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min) {
        throw new Error(`[HistoryTransferManager] ${fieldName} must be a safe integer`);
    }
    return number;
}

function requireTransferKind(value) {
    const transferKind = requireString(value, 'transferKind');
    if (transferKind !== 'linked_device' && transferKind !== 'member_history') {
        throw new Error('[HistoryTransferManager] transferKind is not supported');
    }
    return transferKind;
}

function requireArray(value, fieldName) {
    if (!Array.isArray(value)) {
        throw new Error(`[HistoryTransferManager] ${fieldName} must be an array`);
    }
    return value;
}

function assertExactObjectFields(value, fields, fieldName) {
    const object = requirePlainObject(value, fieldName);
    const expected = new Set(fields);
    for (const key of Object.keys(object)) {
        if (!expected.has(key)) {
            throw new Error(`[HistoryTransferManager] ${fieldName}.${key} is not supported`);
        }
    }
    for (const key of fields) {
        if (!Object.prototype.hasOwnProperty.call(object, key)) {
            throw new Error(`[HistoryTransferManager] ${fieldName}.${key} is required`);
        }
    }
    return object;
}

function assertNoLegacyRoomFields(value, fieldName) {
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            assertNoLegacyRoomFields(value[index], `${fieldName}[${index}]`);
        }
        return;
    }
    if (!isPlainObject(value)) {
        return;
    }
    for (const key of Object.keys(value)) {
        if (key === 'channelId' || key === 'chatChannelId' || key === 'channel_id') {
            throw new Error(`[HistoryTransferManager] ${fieldName}.${key} is not supported`);
        }
        assertNoLegacyRoomFields(value[key], `${fieldName}.${key}`);
    }
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: error?.code || null
    };
}

function base64UrlEncode(bytes) {
    let binary = '';
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let offset = 0; offset < view.length; offset += 0x8000) {
        const slice = view.subarray(offset, offset + 0x8000);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlJson(value) {
    return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

async function sha256Base64Url(value) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(requireString(value, 'digest input')));
    return base64UrlEncode(new Uint8Array(digest));
}

const GRANT_HEADER_FIELDS = Object.freeze([
    'protocol',
    'serverProfileId',
    'transferKind',
    'roomId',
    'requestId',
    'senderDeviceId',
    'recipientDeviceId',
    'startEventId',
    'endEventId',
    'applicationEventCount',
    'applicationEventIdsDigest',
    'grantCiphertextDigest',
    'chunkIndex',
    'chunkCount',
    'partitionIndex',
    'partitionCount',
    'transferProtocol',
    'snapshotDigest',
    'createdAt'
]);
const HISTORY_TRANSFER_OUTCOME_STATES = Object.freeze({
    E2EE_HISTORY_TRANSFER_REAPPROVAL_REQUIRED: 'reapproval-required',
    E2EE_HISTORY_TRANSFER_SNAPSHOT_CONFLICT: 'reapproval-required',
    E2EE_HISTORY_TRANSFER_PROTOCOL_UNSUPPORTED: 'update-required',
    E2EE_HISTORY_TRANSFER_ALREADY_APPROVED: 'already-approved',
    E2EE_HISTORY_TRANSFER_RECORD_TOO_LARGE: 'record-too-large',
    E2EE_HISTORY_TRANSFER_TOO_LARGE: 'too-large',
    E2EE_HISTORY_TRANSFER_REQUEST_EXPIRED: 'request-expired',
    E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED: 'integrity-failed',
    E2EE_PRIVATE_ROOM_GENERATION_STALE: 'membership-changed',
    E2EE_HISTORY_TRANSFER_RECIPIENT_KEY_UNVERIFIED: 'recipient-unverified',
    E2EE_HISTORY_TRANSFER_RECIPIENT_ROOT_UNVERIFIED: 'recipient-root-unverified',
    E2EE_HISTORY_TRANSFER_SENDER_UNTRUSTED: 'sender-untrusted',
    E2EE_HISTORY_TRANSFER_REQUESTER_UNTRUSTED: 'recipient-unverified',
    E2EE_HISTORY_TRANSFER_RETENTION_EXPIRED: 'retention-expired'
});

function historyTransferApproverState(request, previous) {
    if (request.status === 'failed') return HISTORY_TRANSFER_OUTCOME_STATES[request.failureReason];
    if (request.status === 'approved' && request.grantChunkCount !== null && request.storedGrantChunkCount === request.grantChunkCount) return 'sent';
    if (previous === undefined || (previous.state === 'already-approved' && request.status === 'pending')) return 'waiting';
    return previous.state;
}

export function projectHistoryTransferRequest(request, failureReason, ownTrust, now) {
    if (request.recipientImportedAt !== null) return 'imported';
    if (ownTrust !== 'trusted') return 'recipient-unverified';
    if (failureReason !== null) {
        const state = HISTORY_TRANSFER_OUTCOME_STATES[failureReason];
        if (state === undefined) throw new Error(`Unknown history transfer failure: ${failureReason}`);
        return state;
    }
    if (request.status === 'rejected') return 'declined';
    if (request.status === 'expired' || (request.status === 'pending' && Date.parse(request.expiresAt) <= now)) return 'request-expired';
    if (request.status === 'pending') return 'waiting';
    if (request.status === 'approved') return request.approvingDeviceId !== null && request.grantChunkCount !== null && request.storedGrantChunkCount === request.grantChunkCount ? 'importing' : 'waiting-sender';
    throw new Error(`Unknown history transfer request status: ${request.status}`);
}

function projectRequesterRow(request, fact, ownTrust, now) {
    const input = { ...request, recipientImportedAt: fact?.recipientImportedAt ?? request.recipientImportedAt };
    return { ...input, state: projectHistoryTransferRequest(input, input.failureReason, ownTrust, now), importedCount: fact?.importedCount ?? null, grantCount: fact?.grantCount ?? null };
}

async function sha256BytesBase64Url(bytes) {
    return base64UrlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

function concatenateBytes(parts) {
    const output = new Uint8Array(parts.reduce((sum, bytes) => sum + bytes.byteLength, 0));
    let offset = 0;
    for (const bytes of parts) {
        output.set(bytes, offset);
        offset += bytes.byteLength;
    }
    return output;
}

function base64UrlDecode(value) {
    const normalized = requireString(value, 'base64url').replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

function normalizeRequest(request) {
    requirePlainObject(request, 'history transfer request');
    return Object.freeze({
        requestId: requireString(request.requestId, 'request.requestId'),
        transferKind: requireTransferKind(request.transferKind),
        roomId: requireString(request.roomId, 'request.roomId'),
        requesterUserId: requireString(request.requesterUserId, 'request.requesterUserId'),
        requesterDeviceId: requireString(request.requesterDeviceId, 'request.requesterDeviceId'),
        requesterDevice: request.requesterDevice === undefined ? null : request.requesterDevice,
        failureReason: requireNullableString(request.failureReason, 'request.failureReason'),
        approvingDeviceId: request.approvingDeviceId,
        storedGrantChunkCount: requireSafeInteger(request.storedGrantChunkCount, 'request.storedGrantChunkCount'),
        grantChunkCount: request.grantChunkCount === null ? null : requireSafeInteger(request.grantChunkCount, 'request.grantChunkCount', { min: 1 }),
        recipientKeyHeader: request.recipientKeyHeader,
        recipientKeySignature: request.recipientKeySignature,
        recipientImportedAt: request.recipientImportedAt,
        startEventId: request.startEventId === null ? null : requireSafeInteger(request.startEventId, 'request.startEventId', { min: 1 }),
        endEventId: request.endEventId === null ? null : requireSafeInteger(request.endEventId, 'request.endEventId', { min: 1 }),
        status: requireString(request.status, 'request.status'),
        createdAt: requireString(request.createdAt, 'request.createdAt'),
        expiresAt: requireString(request.expiresAt, 'request.expiresAt'),
        decidedAt: request.decidedAt === null ? null : requireString(request.decidedAt, 'request.decidedAt'),
        decidedByUserId: request.decidedByUserId === null ? null : requireString(request.decidedByUserId, 'request.decidedByUserId')
    });
}

function normalizeGrant(grant) {
    requirePlainObject(grant, 'history transfer grant');
    return Object.freeze({
        grantId: requireString(grant.grantId, 'grant.grantId'),
        requestId: requireString(grant.requestId, 'grant.requestId'),
        senderUserId: requireNullableString(grant.senderUserId, 'grant.senderUserId'),
        senderDeviceId: requireString(grant.senderDeviceId, 'grant.senderDeviceId'),
        recipientDeviceId: requireString(grant.recipientDeviceId, 'grant.recipientDeviceId'),
        grantChunkIndex: requireSafeInteger(grant.grantChunkIndex, 'grant.grantChunkIndex'),
        grantChunkCount: requireSafeInteger(grant.grantChunkCount, 'grant.grantChunkCount', { min: 1 }),
        ciphertext: requireString(grant.ciphertext, 'grant.ciphertext'),
        approvalHeader: requireString(grant.approvalHeader, 'grant.approvalHeader'),
        approvalSignature: requireString(grant.approvalSignature, 'grant.approvalSignature'),
        createdAt: requireString(grant.createdAt, 'grant.createdAt')
    });
}

function chunkBytes(bytes, targetSize) {
    const chunks = [];
    for (let offset = 0; offset < bytes.byteLength; offset += targetSize) {
        chunks.push(bytes.slice(offset, Math.min(offset + targetSize, bytes.byteLength)));
    }
    return chunks.length > 0 ? chunks : [new Uint8Array()];
}

function historyTransferRefusal(code, message) {
    return Object.assign(new Error(message), { code });
}

function recipientRefusalReason({ request, header, expected, device, userId }) {
    if (!device) return 'recipient-not-in-room-authority';
    if (request.transferKind === 'linked_device' && request.requesterUserId !== userId) return 'linked-device-account-mismatch';
    if (device.userId !== request.requesterUserId) return 'recipient-account-mismatch';
    if (device.trustState !== 'trusted' && device.trustState !== 'replacement_pending') return 'recipient-not-authoritative';
    if (typeof device.deviceSigningPublicKey !== 'string' || device.deviceSigningPublicKey.length === 0) return 'recipient-signing-key-missing';
    if (!isPlainObject(header) || Object.keys(header).length !== 7) return 'header-shape';
    const mismatchedField = Object.keys(expected).find((key) => header[key] !== expected[key]);
    if (mismatchedField !== undefined) return `header-field:${mismatchedField}`;
    if (!Number.isFinite(Date.parse(header.createdAt))) return 'header-created-at';
    return null;
}

function isRootVerificationRefusal(error) {
    return typeof error?.code === 'string' && (error.code === 'crypto_failed' || error.code.startsWith('root_signing_'));
}

async function recipientRootRefusalReason({ worker, scope, request, device, identityAuthority }) {
    const pin = await worker.getPinnedUserRoot({ userId: request.requesterUserId });
    if (!pin || pin.userId !== request.requesterUserId) return 'requester-root-not-pinned';
    const { credential } = device;
    if (credential.serverProfileId !== scope.serverProfileId || credential.userId !== request.requesterUserId || credential.deviceId !== request.requesterDeviceId) return 'credential-identity-mismatch';
    if (credential.deviceIdentityPublicKey !== device.deviceSigningPublicKey) return 'credential-signing-key-mismatch';
    if (credential.userIdentityPublicKey !== pin.rootPublicKey || credential.userIdentityGeneration !== pin.rootGeneration) return 'credential-root-not-pinned';
    const chain = credential.issuerCertificateChain;
    if (chain.length > 1) return 'credential-issuer-chain-length';
    const signerPublicKey = chain.length === 0 ? pin.rootPublicKey : chain[0].certificate.subjectDevicePublicKey;
    try {
        if (chain.length === 1) {
            const delegation = await worker.verifyRootDelegationChain({
                payloadSignerDevicePublicKey: signerPublicKey,
                certificateChain: chain,
                expectedRootPublicKey: pin.rootPublicKey,
                requiredCapability: 'device-link-approval',
                now: credential.createdAt,
                subjectIssuedAt: credential.createdAt,
                revokedCertificates: identityAuthority.revokedCertificates,
                revokedDeviceIds: identityAuthority.revokedDeviceIds
            });
            if (delegation.verified !== true) return 'credential-delegation';
        }
        const signature = await worker.verifyDeviceSignature({ devicePublicKey: signerPublicKey, payload: deviceCredentialSignaturePayload(credential), signature: credential.deviceSignatureByUserIdentityKey });
        if (signature.verified !== true) return 'credential-signature';
    } catch (error) {
        if (isRootVerificationRefusal(error)) return `credential:${error.code}`;
        throw error;
    }
    return null;
}

function encodeGrantEnvelope({ requestId, transferKind, roomId, records }) {
    return new TextEncoder().encode(JSON.stringify({
        version: HISTORY_TRANSFER_PROTOCOL,
        requestId,
        transferKind,
        roomId,
        records
    }));
}

function partitionGrantRecords(envelope, records) {
    const emptyEnvelopeBytes = encodeGrantEnvelope({ ...envelope, records: [] }).byteLength;
    const encoder = new TextEncoder();
    const partitions = [];
    let current = [];
    let currentBytes = emptyEnvelopeBytes;
    for (const record of records) {
        const recordBytes = encoder.encode(JSON.stringify(record)).byteLength;
        if (emptyEnvelopeBytes + recordBytes > HISTORY_TRANSFER_PARTITION_PLAINTEXT_BYTES) {
            throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_RECORD_TOO_LARGE',
                `One message is larger than one transfer can carry (${HISTORY_TRANSFER_LIMITS.recordBytes / 1024} KB). Nothing was sent; it stays on this device.`);
        }
        const separatorBytes = current.length > 0 ? 1 : 0;
        if (current.length === HISTORY_TRANSFER_MAX_RECORDS || currentBytes + separatorBytes + recordBytes > HISTORY_TRANSFER_PARTITION_PLAINTEXT_BYTES) {
            partitions.push(current);
            current = [];
            currentBytes = emptyEnvelopeBytes;
        }
        currentBytes += (current.length > 0 ? 1 : 0) + recordBytes;
        current.push(record);
    }
    partitions.push(current);
    if (partitions.length > HISTORY_TRANSFER_MAX_PARTITION_COUNT) {
        throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_TOO_LARGE',
            `This room has more history than one transfer can carry (${HISTORY_TRANSFER_LIMITS.records.toLocaleString('en-US')} messages or ${HISTORY_TRANSFER_LIMITS.bytes / (1024 * 1024)} MB). It stays on this device.`);
    }
    return partitions.map((partitionRecords) => {
        const plaintext = encodeGrantEnvelope({ ...envelope, records: partitionRecords });
        if (plaintext.byteLength > HISTORY_TRANSFER_PARTITION_PLAINTEXT_BYTES) {
            throw new Error('[HistoryTransferManager] history transfer partition exceeds its plaintext budget');
        }
        return Object.freeze({ records: partitionRecords, chunks: chunkBytes(plaintext, HISTORY_TRANSFER_TARGET_CHUNK_BYTES) });
    });
}

function validateGrantPartitions(headers) {
    const partitionCount = requireSafeInteger(headers[0].partitionCount, 'grant header partitionCount', { min: 1 });
    if (partitionCount > HISTORY_TRANSFER_MAX_PARTITION_COUNT) {
        throw new Error('[HistoryTransferManager] history transfer grant partition count exceeds the maximum');
    }
    let previous = 0;
    for (const header of headers) {
        if (header.partitionCount !== partitionCount) {
            throw new Error('[HistoryTransferManager] history transfer grants must share one partition count');
        }
        const partitionIndex = requireSafeInteger(header.partitionIndex, 'grant header partitionIndex');
        if (partitionIndex !== previous && partitionIndex !== previous + 1) {
            throw new Error('[HistoryTransferManager] history transfer grant partitions are not contiguous');
        }
        previous = partitionIndex;
    }
    if (headers[0].partitionIndex !== 0 || previous !== partitionCount - 1) {
        throw new Error('[HistoryTransferManager] history transfer grant partition set is incomplete');
    }
    return partitionCount;
}

function currentProtocolGrantHeader(grant) {
    const header = requirePlainObject(JSON.parse(new TextDecoder().decode(base64UrlDecode(grant.approvalHeader))), 'grant approval header');
    if (!Object.hasOwn(header, 'transferProtocol')) {
        throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_REAPPROVAL_REQUIRED',
            'This device cannot read the saved history transfer. Update the other device and ask it to send the history again.');
    }
    if (header.transferProtocol !== HISTORY_TRANSFER_PROTOCOL) {
        throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_PROTOCOL_UNSUPPORTED',
            'This history was sent with a history transfer version this device does not support. Update Speakeasy on this device, then import it again.');
    }
    if (!Object.hasOwn(header, 'applicationEventIdsDigest')) {
        throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_REAPPROVAL_REQUIRED',
            'The saved history transfer has no message inventory. This device cannot import it. Ask the other device to send the history again.');
    }
    return header;
}

function validateGrantSet(grants, { roomId, transferKind }) {
    if (grants.length === 0) {
        return null;
    }
    const first = grants[0];
    const requestId = first.requestId;
    const recipientDeviceId = first.recipientDeviceId;
    const chunkCount = first.grantChunkCount;
    if (grants.length !== chunkCount) {
        throw new Error('[HistoryTransferManager] history transfer grants do not contain the complete chunk set');
    }
    const chunks = new Map();
    const grantIds = [];
    const senderDeviceIds = new Set();
    for (const grant of grants) {
        if (grant.requestId !== requestId) {
            throw new Error('[HistoryTransferManager] history transfer grants must belong to one request');
        }
        if (grant.recipientDeviceId !== recipientDeviceId) {
            throw new Error('[HistoryTransferManager] history transfer grants must share one recipient device');
        }
        if (grant.grantChunkCount !== chunkCount) {
            throw new Error('[HistoryTransferManager] history transfer grants must share one chunk count');
        }
        if (grant.grantChunkIndex >= chunkCount) {
            throw new Error('[HistoryTransferManager] history transfer grant chunk index exceeds chunk count');
        }
        if (chunks.has(grant.grantChunkIndex)) {
            throw new Error('[HistoryTransferManager] duplicate history transfer grant chunk');
        }
        chunks.set(grant.grantChunkIndex, grant);
        grantIds.push(grant.grantId);
        senderDeviceIds.add(grant.senderDeviceId);
    }
    for (let index = 0; index < chunkCount; index += 1) {
        if (!chunks.has(index)) {
            throw new Error('[HistoryTransferManager] history transfer grant chunk set is incomplete');
        }
    }
    if (senderDeviceIds.size !== 1) {
        throw new Error('[HistoryTransferManager] history transfer grants must share one approving sender device');
    }
    return Object.freeze({
        requestId,
        transferKind,
        roomId,
        orderedGrants: Object.freeze([...chunks.keys()].sort((left, right) => left - right).map((index) => chunks.get(index))),
        grantIds: Object.freeze(grantIds),
        senderDeviceIds: Object.freeze([...senderDeviceIds].sort())
    });
}

function validateGrantEnvelope(decoded, expected) {
    const envelope = assertExactObjectFields(decoded, [
        'version',
        'requestId',
        'transferKind',
        'roomId',
        'records'
    ], 'history transfer grant envelope');
    if (requireString(envelope.version, 'history transfer grant envelope.version') !== HISTORY_TRANSFER_PROTOCOL) {
        throw new Error('[HistoryTransferManager] history transfer grant envelope version is not supported');
    }
    if (requireString(envelope.requestId, 'history transfer grant envelope.requestId') !== expected.requestId) {
        throw new Error('[HistoryTransferManager] history transfer grant envelope requestId does not match');
    }
    if (requireTransferKind(envelope.transferKind) !== expected.transferKind) {
        throw new Error('[HistoryTransferManager] history transfer grant envelope transferKind does not match');
    }
    if (requireString(envelope.roomId, 'history transfer grant envelope.roomId') !== expected.roomId) {
        throw new Error('[HistoryTransferManager] history transfer grant envelope roomId does not match');
    }
    const records = requireArray(envelope.records, 'history transfer grant envelope.records');
    assertNoLegacyRoomFields(records, 'history transfer grant envelope.records');
    return records;
}

export class HistoryTransferManager {
    constructor(dependencies = {}) {
        if (!isPlainObject(dependencies)) {
            throw new Error('[HistoryTransferManager] dependencies must be an object');
        }
        if (!dependencies.socketGateway || typeof dependencies.socketGateway.request !== 'function') {
            throw new Error('[HistoryTransferManager] socketGateway.request is required');
        }
        if (typeof dependencies.getDeviceIdentityManager !== 'function') {
            throw new Error('[HistoryTransferManager] getDeviceIdentityManager is required');
        }
        if (typeof dependencies.getMLSGroupManager !== 'function') {
            throw new Error('[HistoryTransferManager] getMLSGroupManager is required');
        }
        this.source = SOURCE;
        if (!dependencies.logger?.client) throw new Error('[HistoryTransferManager] logger.client is required');
        this.logger = dependencies.logger;
        this.socketGateway = dependencies.socketGateway;
        this.getDeviceIdentityManager = dependencies.getDeviceIdentityManager;
        this.getMLSGroupManager = dependencies.getMLSGroupManager;
        for (const name of ['getConversationCryptoManager', 'addGlobalEventListener', 'removeGlobalEventListener', 'createCustomEvent', 'dispatchGlobalEvent', 'getRoomsData', 'getRemovedRooms']) {
            if (typeof dependencies[name] !== 'function') throw new Error(`[HistoryTransferManager] ${name} is required`);
            this[name] = dependencies[name];
        }
        this._owner = null;
        this._bindings = [];
        this._expiryTimer = null;
        this._requesterFacts = new Map();
        this._requesterOperationFacts = new Map();
        this._requesterListings = new Map();
        this._approvals = [];
        this._visibleRequests = {
            linkedDevice: [],
            memberHistory: []
        };
        this._managedRoom = null;
        this._lastApprovalResult = null;
        this._lastImportResult = null;
        this._status = Object.freeze({
            state: 'ready',
            message: 'Room-native encrypted history transfer is available.'
        });
        this._projectRequesterRooms([], null);
    }

    setupEventHandlers() {
        if (this._bindings.length) throw new Error('History transfer handlers already installed');
        const bind = (name, callback) => {
            const handler = (event) => { callback(event).catch((error) => this._logError(error)); };
            this.addGlobalEventListener(name, handler);
            this._bindings.push([name, handler]);
        };
        bind('e2eeRoomHistoryTransferRequestPending', async () => { await this.refreshApprovals(); });
        bind('e2eeRoomHistoryTransferRequestDecided', async (event) => {
            const data = event.detail;
            if (data.serverProfileId !== this._identity().scope.serverProfileId) return;
            await this.refreshApprovals();
        });
        bind(DEVICE_IDENTITY_READY_EVENT, async () => {
            await this._retireOwner();
            this._resetSnapshot();
            this._publish();
            await this.refreshApprovals();
        });
        bind('client-v2-text-room-mls-ready', async (event) => {
            while (this._owner?.retired) await this._owner.retired;
            await this.resumeRoom(event.detail.roomId);
        });
        bind('e2ee-session-signed-out', async () => {
            await this._retireOwner();
            this._resetSnapshot();
            this._publish();
        });
        bind(DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT, async () => {
            await this._retireOwner();
            this._resetSnapshot();
            this._publish();
        });
    }

    _retireOwner() {
        const owner = this._owner;
        if (!owner) return Promise.resolve();
        if (owner.retired === null) {
            owner.active = false;
            owner.retryCancellation.abort();
            owner.retired = Promise.allSettled([...[...owner.tasks.values()].map((entry) => entry.task), ...owner.calls]).then(() => {
                if (this._owner === owner) this._owner = null;
            });
        }
        return owner.retired;
    }

    async teardown() {
        for (const [name, handler] of this._bindings) this.removeGlobalEventListener(name, handler);
        this._bindings = [];
        clearTimeout(this._expiryTimer);
        this._expiryTimer = null;
        await this._retireOwner();
        this._resetSnapshot();
        this._publish();
    }

    _resetSnapshot() {
        this._requesterFacts = new Map();
        this._requesterOperationFacts = new Map();
        this._requesterListings = new Map();
        this._approvals = [];
        this._visibleRequests = { linkedDevice: [], memberHistory: [] };
        this._managedRoom = null;
        this._lastApprovalResult = null;
        this._lastImportResult = null;
        this._status = Object.freeze({ state: 'ready', message: 'Room-native encrypted history transfer is available.' });
        this._projectRequesterRooms([], null);
    }

    _publish() {
        if (this._owner && !this._owner.active) return;
        clearTimeout(this._expiryTimer);
        this._expiryTimer = null;
        const pending = this._requester.rooms.filter((room) => room.state === 'waiting' && room.status === 'pending' && room.expiresAt);
        const deadlines = pending.map((room) => Date.parse(room.expiresAt));
        if (deadlines.length) this._expiryTimer = setTimeout(() => {
            this.refreshApprovals().catch((error) => this._logError(error));
        }, Math.max(1, Math.min(...deadlines) - Date.now()));
        this.dispatchGlobalEvent(this.createCustomEvent(HISTORY_TRANSFER_STATE_CHANGED_EVENT, { detail: this.getSnapshot() }));
    }

    _logError(error) {
        const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
        this.logger.client[level]('[HistoryTransferManager] History transfer failed', error);
    }

    _accountOwner() {
        const { scope } = this._identity();
        const identity = `${scope.serverProfileId}:${scope.userId}:${scope.deviceId}`;
        if (this._owner && this._owner.identity !== identity) throw new Error('History transfer identity changed before its owner retired');
        if (!this._owner) this._owner = { identity, active: true, retired: null, tasks: new Map(), retryCancellation: new AbortController(), calls: new Set() };
        return this._owner;
    }

    _accountOperation(key, run) {
        const owner = this._accountOwner();
        if (!owner.active) throw new Error('History transfer owner is retiring');
        const running = owner.tasks.get(key);
        if (running) {
            if (key === 'refresh' || key.startsWith('resume:')) running.rerun = true;
            return running.task;
        }
        const entry = { rerun: false, task: null };
        entry.task = Promise.resolve().then(async () => {
            try {
                let result = this.getSnapshot();
                const failures = [];
                do {
                    entry.rerun = false;
                    if (!owner.active) break;
                    try { result = await run(owner); } catch (error) { failures.push(error); }
                } while (entry.rerun && owner.active);
                if (failures.length === 1) throw failures[0];
                if (failures.length > 1) throw new AggregateError(failures, 'History transfer account operation failed');
                return result;
            } finally {
                if (owner.tasks.get(key) === entry) owner.tasks.delete(key);
                if (key === 'request') this._publish();
            }
        });
        owner.tasks.set(key, entry);
        return entry.task;
    }

    async _ownedCall(run) {
        const owner = this._accountOwner();
        if (!owner.active) throw new Error('History transfer owner is retiring');
        const call = run(owner);
        owner.calls.add(call);
        try {
            return await call;
        } finally {
            owner.calls.delete(call);
        }
    }

    _untilOwnerRetires(owner, work) {
        const { signal } = owner.retryCancellation;
        return new Promise((resolve, reject) => {
            const retired = () => reject(signal.reason);
            if (signal.aborted) retired();
            else signal.addEventListener('abort', retired, { once: true });
            work.then(resolve, reject).finally(() => signal.removeEventListener('abort', retired));
        });
    }

    _rooms() {
        return [...this.getRoomsData().filter((room) => room.roomType === 'text'),
            ...this.getRemovedRooms().filter((room) => room.roomType === 'text')];
    }

    _removedRoom(roomId) {
        return this.getRemovedRooms().find(room => room.roomId === roomId) ?? null;
    }

    async _roomStep(owner, room, run) {
        if (!owner.active) return;
        try {
            const result = await run();
            if (owner.active && result?.outcome === 'refused') {
                room.state = 'not-available';
                this.logger.client.debug('[HistoryTransferManager] History is not available in this room', result);
            }
        } catch (error) {
            if (!owner.active) return;
            room.state = HISTORY_TRANSFER_OUTCOME_STATES[error.code] ?? 'error';
            room.error = normalizeError(error);
            this.logger.client.debug('[HistoryTransferManager] History transfer room step failed', { roomId: room.roomId, requestId: room.requestId, state: room.state, code: room.error.code });
            this._logError(error);
        }
        if (owner.active) this._publish();
    }

    async _ensureRoom(roomId) {
        const removed = this._removedRoom(roomId);
        if (removed !== null) return removed.historyTransfer === 'offered' ? { outcome: 'retained' } : { outcome: 'refused', reason: 'history-not-available' };
        return await this.getMLSGroupManager().ensureRoomConversationGroup(roomId);
    }

    requestHistoryForThisDevice() {
        return this._accountOperation('request', async (owner) => {
            this._publish();
            for (const room of this._rooms()) {
                if (!owner.active) break;
                this._requesterOperationFacts.delete(room.roomId);
                try {
                    const enrollment = await this._ensureRoom(room.roomId);
                    if (!owner.active) break;
                    if (enrollment?.outcome === 'refused') {
                        this._requesterOperationFacts.set(room.roomId, { state: 'not-available' });
                        continue;
                    }
                    await this.requestLinkedDeviceHistory({ roomId: room.roomId });
                    if (owner.active) this._requesterOperationFacts.delete(room.roomId);
                } catch (error) {
                    if (!owner.active) break;
                    this._requesterOperationFacts.set(room.roomId, { state: HISTORY_TRANSFER_OUTCOME_STATES[error.code] ?? 'error', error: normalizeError(error) });
                    this._logError(error);
                }
            }
            if (owner.active) await this.refreshApprovals();
            return this.getSnapshot();
        });
    }

    requestHistoryForRoom(roomId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        return this._accountOperation(`request-room:${normalizedRoomId}`, async (owner) => {
            const room = this._rooms().find(entry => entry.roomId === normalizedRoomId);
            if (!room) return { outcome: 'refused', reason: 'room-not-available' };
            this._requester.phase = 'requesting';
            this._publish();
            try {
                const result = { roomId: normalizedRoomId, roomName: room.name };
                await this._roomStep(owner, result, async () => {
                    const enrollment = await this._ensureRoom(normalizedRoomId);
                    if (!owner.active || enrollment?.outcome === 'refused') return enrollment;
                    return await this.requestLinkedDeviceHistory({ roomId: normalizedRoomId });
                });
                if (owner.active) {
                    if (result.state) this._requesterOperationFacts.set(normalizedRoomId, { state: result.state, error: result.error });
                    else this._requesterOperationFacts.delete(normalizedRoomId);
                    await this.refreshApprovals();
                }
                return this.getSnapshot();
            } finally {
                if (owner.active) {
                    this._requester.phase = 'ready';
                    this._publish();
                }
            }
        });
    }

    refreshApprovals() {
        return this._accountOperation('refresh', async (owner) => {
            const { scope } = this._identity();
            const groups = new Map();
            for (const room of this._rooms()) {
                if (!owner.active) break;
                if (this._removedRoom(room.roomId) === null && !this.getMLSGroupManager().getCachedRoomConversationMlsState(room.roomId)) continue;
                const row = { roomId: room.roomId, roomName: room.name };
                await this._roomStep(owner, row, async () => {
                    if (!owner.active) return;
                    const enrollment = await this._ensureRoom(room.roomId);
                    if (enrollment?.outcome === 'refused') return enrollment;
                    if (!owner.active) return;
                    const requests = await this.listHistoryTransferRequests({ roomId: room.roomId, transferKind: 'linked_device' });
                    if (!owner.active) return;
                    this._requesterListings.set(room.roomId, requests.map((request) => ({ ...request, roomName: room.name })));
                    this._requesterFacts.delete(room.roomId);
                    for (const request of requests) {
                        if (request.requesterDeviceId === scope.deviceId || request.recipientImportedAt !== null) continue;
                        if (!['pending', 'approved'].includes(request.status) && !(request.status === 'failed' && HISTORY_TRANSFER_SOURCE_REFUSAL_REASONS.includes(request.failureReason))) continue;
                        let group = groups.get(request.requesterDeviceId);
                        if (!group) {
                            group = { requesterDeviceId: request.requesterDeviceId, deviceLabel: request.requesterDevice.deviceLabel, deviceFingerprint: request.requesterDevice.deviceFingerprint, createdAt: request.createdAt, rooms: [] };
                            groups.set(request.requesterDeviceId, group);
                        }
                        const previous = this._approvals.flatMap((entry) => entry.rooms).find((entry) => entry.requestId === request.requestId);
                        const state = historyTransferApproverState(request, previous);
                        group.rooms.push(previous ? Object.assign(previous, request, { roomName: room.name, state }) : { ...request, roomName: room.name, state });
                    }
                });
                if (owner.active && row.state) this._requesterFacts.set(room.roomId, { state: row.state === 'error' ? 'retry-required' : row.state, error: row.error });
            }
            if (owner.active) {
                this._approvals = [...groups.values()];
                await this._projectRequesterRooms([...this._requesterListings.values()].flat(), owner);
            }
            return this.getSnapshot();
        });
    }

    approveDevice(requesterDeviceId) {
        return this._decideDevice(requesterDeviceId, 'approve');
    }

    declineDevice(requesterDeviceId) {
        return this._decideDevice(requesterDeviceId, 'decline');
    }

    _decideDevice(requesterDeviceId, action) {
        return this._accountOperation(`decide:${requesterDeviceId}`, async (owner) => {
            const group = this._approvals.find((entry) => entry.requesterDeviceId === requesterDeviceId);
            if (!group) throw new Error('History transfer request is no longer available');
            for (const room of group.rooms) {
                if (!owner.active) break;
                if (action === 'approve' && HISTORY_TRANSFER_FINISHED_APPROVER_STATES.includes(room.state)) continue;
                if (action === 'decline' && room.status !== 'pending') continue;
                await this._roomStep(owner, room, async () => {
                    const enrollment = await this._ensureRoom(room.roomId);
                    if (enrollment?.outcome === 'refused') return enrollment;
                    if (!owner.active) return;
                    if (action === 'approve') {
                        room.state = 'sending'; this._publish();
                        const result = await this.approveRequest(room);
                        if (result.outcome === 'refused') return result;
                        if (owner.active) Object.assign(room, { state: 'sent', status: 'approved', applicationEventCount: result.applicationEventCount, submittedGrantCount: result.submittedGrantCount });
                    } else {
                        await this.rejectHistoryTransferRequest({ ...room, failureReason: null });
                        if (owner.active) Object.assign(room, { state: 'declined', status: 'rejected' });
                    }
                });
            }
            return this.getSnapshot();
        });
    }

    async resumeRoom(roomId) {
        return await this._accountOperation(`resume:${roomId}`, async (owner) => {
            if (!this.getMLSGroupManager().getCachedRoomConversationMlsState(roomId)) {
                this.logger.client.debug('[HistoryTransferManager] History transfer resume skipped', { roomId, reason: 'room-state-not-cached' });
                return this.getSnapshot();
            }
            await this.refreshApprovals();
            const { scope } = this._identity();
            const approvalRows = this._approvals.flatMap((group) => group.rooms);
            const resumable = approvalRows.filter((room) => room.roomId === roomId && room.approvingDeviceId === scope.deviceId
                && room.grantChunkCount !== null && room.storedGrantChunkCount < room.grantChunkCount);
            this.logger.client.debug('[HistoryTransferManager] History transfer resume evaluated', { roomId, approvalRowCount: approvalRows.length, resumableRequestIds: resumable.map((room) => room.requestId) });
            for (const room of resumable) {
                this.logger.client.debug('[HistoryTransferManager] History transfer resuming', { roomId, requestId: room.requestId, storedGrantChunkCount: room.storedGrantChunkCount, grantChunkCount: room.grantChunkCount });
                await this._roomStep(owner, room, async () => {
                    room.state = 'sending';
                    this._publish();
                    const result = await this.approveRequest(room);
                    if (result.outcome === 'refused') return result;
                    if (owner.active) Object.assign(room, { state: 'sent', status: 'approved', applicationEventCount: result.applicationEventCount, submittedGrantCount: result.submittedGrantCount });
                });
            }
            return this.getSnapshot();
        });
    }

    async _projectRequesterRooms(listing, owner) {
        const scope = owner === null ? null : this._identity().scope;
        const ownTrust = owner !== null && this.getDeviceIdentityManager().getDeviceLinkingState().trustedDevices.some((device) => device.deviceId === scope.deviceId && device.trustState !== 'revoked') ? 'trusted' : 'revoked';
        const requests = owner === null ? [] : listing.filter((request) => request.requesterDeviceId === scope.deviceId);
        const projected = requests.map((request) => projectRequesterRow(request, this._requesterFacts.get(request.requestId), ownTrust, Date.now()));
        const publishRows = () => {
            const latest = new Map();
            for (const row of projected) latest.set(row.roomId, row);
            const rows = [];
            for (const room of owner === null ? [] : this._rooms()) {
                const row = latest.get(room.roomId);
                const fact = this._requesterOperationFacts.get(room.roomId) ?? this._requesterFacts.get(room.roomId);
                if (fact && row?.state !== 'imported') rows.push({ ...row, roomId: room.roomId, roomName: room.name, state: fact.state, error: fact.error });
                else if (row) rows.push(row);
            }
            this._requester = { phase: owner === null ? 'ready' : projected.some((row) => row.state === 'importing') ? 'importing' : 'waiting', rooms: rows };
            if (owner !== null) this._publish();
        };
        publishRows();
        for (const [index, request] of requests.entries()) {
            if (!owner.active) return;
            if (projected[index].state !== 'importing') continue;
            try {
                await this.importApprovedHistory(request, owner);
                if (!owner.active) return;
                projected[index] = projectRequesterRow(request, this._requesterFacts.get(request.requestId), ownTrust, Date.now());
            } catch (error) {
                if (!owner.active) return;
                projected[index].state = HISTORY_TRANSFER_OUTCOME_STATES[error.code] ?? 'retry-required';
                projected[index].error = normalizeError(error);
                this._logError(error);
            }
            publishRows();
        }
        if (owner !== null && owner.active) {
            this._requester.phase = 'ready';
            this._publish();
        }
    }

    async importApprovedHistory(request, owner) {
        const { scope } = this._identity();
        let imported = this._requesterFacts.get(request.requestId)?.imported;
        if (!imported) {
            imported = await this.importAvailableGrants(request);
            if (!owner.active) return;
            this._requesterFacts.set(request.requestId, { imported, importedCount: imported.imported.importedCount, grantCount: imported.grantCount });
        }
        const completed = await this._request('e2eeCompleteRoomHistoryTransferImport', { ...this._base(scope), historyTransferProtocol: HISTORY_TRANSFER_PROTOCOL, requestId: request.requestId, transferKind: request.transferKind, roomId: request.roomId, recipientDeviceId: scope.deviceId, importedEventIds: imported.imported.eventIds }, 'e2eeRoomHistoryTransferImportCompleted', owner);
        if (!owner.active) return;
        this._requesterFacts.set(request.requestId, { ...this._requesterFacts.get(request.requestId), recipientImportedAt: completed.recipientImportedAt });
        this.dispatchGlobalEvent(this.createCustomEvent(ROOM_HISTORY_IMPORTED_EVENT, { detail: { roomId: request.roomId, requestId: request.requestId } }));
    }

    _recordError(error) {
        this._status = Object.freeze({
            state: Object.hasOwn(HISTORY_TRANSFER_OUTCOME_STATES, error?.code) ? HISTORY_TRANSFER_OUTCOME_STATES[error.code] : 'error',
            message: error?.message || String(error),
            error: normalizeError(error)
        });
        this._publish();
    }

    _identity() {
        const manager = this.getDeviceIdentityManager();
        if (!manager || typeof manager.getReadyScope !== 'function' || typeof manager.getWorkerClient !== 'function') {
            throw new Error('[HistoryTransferManager] DeviceIdentityManager is unavailable');
        }
        const scope = manager.getReadyScope();
        const worker = manager.getWorkerClient();
        if (!worker) {
            throw new Error('[HistoryTransferManager] E2EE MLS worker is unavailable');
        }
        return { scope, worker };
    }

    _base(scope) {
        return Object.freeze({
            serverProfileId: requireString(scope.serverProfileId, 'scope.serverProfileId'),
            protocol: E2EE_PROTOCOL,
            ciphersuite: E2EE_CIPHERSUITE,
            mlsProtocolVersion: E2EE_MLS_PROTOCOL_VERSION
        });
    }

    async _request(eventName, payload, expectedEvent, owner) {
        const response = await this.socketGateway.request(eventName, payload, { owner: this.source, rateLimitRetrySignal: owner.retryCancellation.signal });
        requirePlainObject(response, 'socket response');
        if (requireString(response.event, 'socket response.event') !== expectedEvent) {
            throw new Error(`[HistoryTransferManager] expected ${expectedEvent} response`);
        }
        return requirePlainObject(response.data, `${expectedEvent}.data`);
    }

    _rememberRequests(transferKind, roomId, requests) {
        const normalized = requests.map(normalizeRequest);
        if (transferKind === 'linked_device') {
            this._visibleRequests.linkedDevice = normalized;
        } else {
            this._visibleRequests.memberHistory = normalized;
        }
        this._managedRoom = roomId;
        this._publish();
        return normalized;
    }

    getSnapshot() {
        return Object.freeze({
            source: this.source,
            requester: { ...structuredClone(this._requester), phase: this._owner?.tasks.has('request') ? 'requesting' : this._requester.phase },
            approvals: structuredClone(this._approvals),
            status: this._status,
            visibleRequests: Object.freeze({
                linkedDevice: Object.freeze([...this._visibleRequests.linkedDevice]),
                memberHistory: Object.freeze([...this._visibleRequests.memberHistory])
            }),
            managedRoom: this._managedRoom,
            lastApprovalResult: this._lastApprovalResult,
            lastImportResult: this._lastImportResult
        });
    }

    async createHistoryTransferRequest({ roomId, transferKind = 'linked_device', startEventId = null, endEventId = null } = {}) {
        return await this._ownedCall(async (owner) => {
            const normalizedRoomId = requireString(roomId, 'roomId');
            const normalizedTransferKind = requireTransferKind(transferKind);
            const { scope, worker } = this._identity();
            const device = this.getDeviceIdentityManager().getDeviceLinkingState().trustedDevices.find((row) => row.deviceId === scope.deviceId);
            if (!device) throw new Error('History transfer requesting device is not trusted');
            try {
                const challenge = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
                const { sealedPayload } = await worker.sealToDevice({ senderDeviceId: scope.deviceId, recipientHpkePublicKey: device.hpkePublicKey, plaintext: challenge });
                const opened = await worker.openDeviceSeal({ recipientDeviceId: scope.deviceId, sealedPayload });
                const expected = base64UrlDecode(challenge);
                const actual = base64UrlDecode(opened.plaintext);
                if (actual.length !== expected.length || actual.some((byte, index) => byte !== expected[index])) throw new Error('Recipient key possession mismatch');
            } catch (cause) {
                const error = historyTransferRefusal('E2EE_HISTORY_TRANSFER_RECIPIENT_KEY_UNVERIFIED', 'Could not verify this device before requesting history');
                error.cause = cause;
                throw error;
            }
            const recipientKeyHeader = base64UrlJson({ protocol: 'speakeasy-history-transfer-recipient-key-v1', serverProfileId: scope.serverProfileId, roomId: normalizedRoomId, transferKind: normalizedTransferKind, requesterDeviceId: scope.deviceId, hpkePublicKey: device.hpkePublicKey, createdAt: new Date().toISOString() });
            const signed = await worker.signDevicePayload({ deviceId: scope.deviceId, payload: recipientKeyHeader });
            try {
                const data = await this._request('e2eeCreateRoomHistoryTransferRequest', {
                    ...this._base(scope),
                    historyTransferProtocol: HISTORY_TRANSFER_PROTOCOL,
                    transferKind: normalizedTransferKind,
                    roomId: normalizedRoomId,
                    requesterDeviceId: scope.deviceId,
                    recipientKeyHeader,
                    recipientKeySignature: signed.signature,
                    startEventId: startEventId === null ? null : requireSafeInteger(startEventId, 'startEventId', { min: 1 }),
                    endEventId: endEventId === null ? null : requireSafeInteger(endEventId, 'endEventId', { min: 1 })
                }, RESPONSE_EVENTS.requestCreated, owner);
                const request = normalizeRequest(data.request);
                this._rememberRequests(normalizedTransferKind, normalizedRoomId, [request]);
                this._status = Object.freeze({ state: 'ready', message: 'History transfer request created.' });
                this._publish();
                return request;
            } catch (error) {
                this._recordError(error);
                throw error;
            }
        });
    }

    async requestLinkedDeviceHistory(options = {}) {
        return await this.createHistoryTransferRequest({
            ...options,
            transferKind: 'linked_device'
        });
    }

    async listHistoryTransferRequests({ roomId, transferKind = 'member_history' } = {}) {
        return await this._ownedCall(async (owner) => {
            const normalizedRoomId = requireString(roomId, 'roomId');
            const normalizedTransferKind = requireTransferKind(transferKind);
            const { scope } = this._identity();
            try {
                const data = await this._request('e2eeListRoomHistoryTransferRequests', {
                    ...this._base(scope),
                    transferKind: normalizedTransferKind,
                    roomId: normalizedRoomId,
                    requesterDeviceId: scope.deviceId
                }, RESPONSE_EVENTS.requestsListed, owner);
                return this._rememberRequests(normalizedTransferKind, normalizedRoomId, requireArray(data.requests, 'requests'));
            } catch (error) {
                this._recordError(error);
                throw error;
            }
        });
    }

    _conversationCryptoManager() {
        const manager = this.getConversationCryptoManager();
        if (!manager || typeof manager.exportDecryptedApplicationEventRecordPage !== 'function') {
            throw new Error('[HistoryTransferManager] ConversationCryptoManager history export API is unavailable');
        }
        return manager;
    }

    async approveRequest(request) {
        return await this._ownedCall(async (owner) => {
            try {
                return await this._approveRequest(owner, request);
            } catch (error) {
                this._recordError(error);
                if (HISTORY_TRANSFER_SOURCE_REFUSAL_REASONS.includes(error.code) && request.status === 'pending') {
                    await this.rejectHistoryTransferRequest({ requestId: request.requestId, roomId: request.roomId, transferKind: request.transferKind, failureReason: error.code });
                }
                throw error;
            }
        });
    }

    async _exportTransferRecords(normalizedRequest) {
        const conversationCryptoManager = this._conversationCryptoManager();
        const records = [];
        let afterEventId = null;
        for (;;) {
            const page = requirePlainObject(await conversationCryptoManager.exportDecryptedApplicationEventRecordPage({
                roomId: normalizedRequest.roomId,
                startEventId: normalizedRequest.startEventId,
                endEventId: normalizedRequest.endEventId,
                afterEventId,
                limit: HISTORY_TRANSFER_MAX_RECORDS
            }), 'decrypted application record page');
            records.push(...requireArray(page.records, 'decrypted application record page.records'));
            if (records.length > HISTORY_TRANSFER_MAX_TRANSFER_RECORDS) {
                throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_TOO_LARGE',
                    `This room has more history than one transfer can carry (${HISTORY_TRANSFER_LIMITS.records.toLocaleString('en-US')} messages or ${HISTORY_TRANSFER_LIMITS.bytes / (1024 * 1024)} MB). It stays on this device.`);
            }
            if (page.complete === true) {
                return records;
            }
            const nextAfterEventId = requireSafeInteger(page.nextAfterEventId, 'decrypted application record page.nextAfterEventId', { min: 1 });
            if (afterEventId !== null && nextAfterEventId <= afterEventId) {
                throw new Error('[HistoryTransferManager] decrypted application record export did not advance');
            }
            afterEventId = nextAfterEventId;
        }
    }

    async _approveRequest(owner, request) {
        const normalizedRequest = normalizeRequest(request);
        const requesterDevice = requirePlainObject(normalizedRequest.requesterDevice, 'request.requesterDevice');
        const recipient = await this._verifyRecipient(owner, normalizedRequest, requesterDevice);
        if (recipient.outcome === 'refused') return recipient;
        const recipientHpkePublicKey = recipient.hpkePublicKey;
        const { scope, worker } = this._identity();
        if (typeof worker.sealToDevice !== 'function' || typeof worker.signDevicePayload !== 'function') {
            throw new Error('[HistoryTransferManager] worker sealToDevice and signDevicePayload are required');
        }
        const normalizedRecords = await this._exportTransferRecords(normalizedRequest);
        const partitions = partitionGrantRecords({
            requestId: normalizedRequest.requestId,
            transferKind: normalizedRequest.transferKind,
            roomId: normalizedRequest.roomId
        }, normalizedRecords);
        const snapshotDigest = await sha256BytesBase64Url(concatenateBytes(partitions.flatMap((partition) => partition.chunks)));
        const applicationEventIdsDigest = await sha256Base64Url(JSON.stringify(normalizedRecords.map((record) => record.event.eventId)));
        const chunkCount = partitions.reduce((total, partition) => total + partition.chunks.length, 0);
        this.logger.client.debug('[HistoryTransferManager] History transfer grant submission started', { roomId: normalizedRequest.roomId, requestId: normalizedRequest.requestId, applicationEventCount: normalizedRecords.length, partitionCount: partitions.length, chunkCount, snapshotDigest });
        const sequence = partitions.flatMap((partition, partitionIndex) => partition.chunks.map((chunk) => ({ chunk, partitionIndex })));
        const grants = [];
        for (let index = 0; index < sequence.length; index += 1) {
            const { chunk, partitionIndex } = sequence[index];
            const sealed = await worker.sealToDevice({
                senderDeviceId: scope.deviceId,
                recipientHpkePublicKey,
                plaintext: base64UrlEncode(chunk)
            });
            const grantCiphertext = requireString(sealed.sealedPayload, 'sealed.sealedPayload');
            const header = {
                protocol: E2EE_PROTOCOL,
                serverProfileId: scope.serverProfileId,
                transferKind: normalizedRequest.transferKind,
                roomId: normalizedRequest.roomId,
                requestId: normalizedRequest.requestId,
                senderDeviceId: scope.deviceId,
                recipientDeviceId: normalizedRequest.requesterDeviceId,
                startEventId: normalizedRequest.startEventId,
                endEventId: normalizedRequest.endEventId,
                applicationEventCount: normalizedRecords.length,
                applicationEventIdsDigest,
                grantCiphertextDigest: await sha256Base64Url(grantCiphertext),
                chunkIndex: index,
                chunkCount,
                partitionIndex,
                partitionCount: partitions.length,
                transferProtocol: HISTORY_TRANSFER_PROTOCOL,
                snapshotDigest,
                createdAt: new Date().toISOString()
            };
            const approvalHeader = base64UrlJson(header);
            const signature = await worker.signDevicePayload({
                deviceId: scope.deviceId,
                payload: approvalHeader
            });
            const data = await this._request('e2eeSubmitRoomHistoryTransferGrant', {
                ...this._base(scope),
                historyTransferProtocol: HISTORY_TRANSFER_PROTOCOL,
                requestId: normalizedRequest.requestId,
                transferKind: normalizedRequest.transferKind,
                roomId: normalizedRequest.roomId,
                senderDeviceId: scope.deviceId,
                recipientDeviceId: normalizedRequest.requesterDeviceId,
                grantCiphertext,
                grantChunkIndex: index,
                grantChunkCount: chunkCount,
                approvalHeader,
                approvalSignature: requireString(signature.signature, 'signature.signature')
            }, RESPONSE_EVENTS.grantSubmitted, owner);
            grants.push(normalizeGrant(data.grant));
            if (index === sequence.length - 1 || sequence[index + 1].partitionIndex !== partitionIndex) {
                this.logger.client.debug('[HistoryTransferManager] History transfer grant partition submitted', { requestId: normalizedRequest.requestId, partitionIndex, partitionCount: partitions.length, chunkIndex: index, chunkCount });
            }
        }
        this.logger.client.debug('[HistoryTransferManager] History transfer grant submission finished', { roomId: normalizedRequest.roomId, requestId: normalizedRequest.requestId, submittedGrantCount: grants.length, snapshotDigest });
        this._lastApprovalResult = Object.freeze({
            roomId: normalizedRequest.roomId,
            requestId: normalizedRequest.requestId,
            transferKind: normalizedRequest.transferKind,
            applicationEventCount: normalizedRecords.length,
            partitionCount: partitions.length,
            snapshotDigest,
            submittedGrantCount: grants.length,
            grants
        });
        this._publish();
        return this._lastApprovalResult;
    }

    async getHistoryTransferGrants({ roomId, transferKind, requestId, fromChunkIndex } = {}) {
        return await this._ownedCall(async (owner) => {
            const normalizedRoomId = requireString(roomId, 'roomId');
            const normalizedTransferKind = requireTransferKind(transferKind);
            const normalizedRequestId = requireString(requestId, 'requestId');
            const normalizedFromChunkIndex = requireSafeInteger(fromChunkIndex, 'fromChunkIndex');
            const { scope } = this._identity();
            try {
                const data = await this._request('e2eeGetRoomHistoryTransferGrants', {
                    ...this._base(scope),
                    historyTransferProtocol: HISTORY_TRANSFER_PROTOCOL,
                    requestId: normalizedRequestId,
                    roomId: normalizedRoomId,
                    transferKind: normalizedTransferKind,
                    recipientDeviceId: scope.deviceId,
                    fromChunkIndex: normalizedFromChunkIndex
                }, RESPONSE_EVENTS.grantsListed, owner);
                if (requireString(data.requestId, 'grants.requestId') !== normalizedRequestId) {
                    throw new Error('[HistoryTransferManager] history transfer grants response requestId does not match');
                }
                return requireArray(data.grants, 'grants').map((grant) => Object.freeze({ ...normalizeGrant(grant), senderAuthority: data.senderAuthority }));
            } catch (error) {
                this._recordError(error);
                throw error;
            }
        });
    }

    async _authenticatedHistoricalSignerKey(grant) {
        const { worker } = this._identity();
        const authority = requirePlainObject(grant.senderAuthority, 'grant.senderAuthority');
        const signingPublicKey = requireString(authority.deviceSigningPublicKey, 'grant.senderAuthority.deviceSigningPublicKey');
        const chain = requireArray(authority.certificateChain, 'grant.senderAuthority.certificateChain');
        const leaf = requirePlainObject(chain.at(-1)?.signedCertificate?.certificate, 'history signer leaf certificate');
        if (authority.deviceId !== grant.senderDeviceId || authority.userId !== grant.senderUserId
            || leaf.subjectDeviceId !== grant.senderDeviceId || leaf.subjectUserId !== grant.senderUserId
            || leaf.subjectDevicePublicKey !== signingPublicKey) {
            throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED', 'History sender certificate does not match the transfer');
        }
        const issuedAt = Date.parse(grant.createdAt);
        const revokedAt = authority.revokedAt === null ? null : Date.parse(requireString(authority.revokedAt, 'grant.senderAuthority.revokedAt'));
        if (!Number.isFinite(issuedAt) || (revokedAt !== null && !Number.isFinite(revokedAt))) {
            throw new Error('[HistoryTransferManager] history sender authority has an invalid timestamp');
        }
        if (revokedAt !== null && issuedAt >= revokedAt) {
            throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_SENDER_UNTRUSTED', 'This history was sent by a device you untrusted. Request history from a trusted device.');
        }
        const pinned = await worker.getPinnedUserRoot({ userId: grant.senderUserId });
        if (!pinned || pinned.userId !== grant.senderUserId) {
            throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED', 'History sender root is not pinned locally');
        }
        for (const [index, entry] of chain.entries()) {
            if (entry.revokedAt === null) continue;
            const revoked = Date.parse(requireString(entry.revokedAt, 'history signer certificate revokedAt'));
            if (!Number.isFinite(revoked)) throw new Error('History signer certificate has an invalid revocation timestamp');
            const authorizedAt = index === chain.length - 1 ? issuedAt : Date.parse(chain[index + 1].signedCertificate.certificate.issuedAt);
            if (!Number.isFinite(authorizedAt)) throw new Error('History signer certificate has an invalid issuance timestamp');
            if (authorizedAt >= revoked) throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_SENDER_UNTRUSTED', 'This history was sent by a device you untrusted. Request history from a trusted device.');
        }
        const verified = await worker.verifyRootDelegationChain({
            payloadSignerDevicePublicKey: signingPublicKey,
            certificateChain: chain.map((entry) => entry.signedCertificate),
            expectedRootPublicKey: requireString(pinned.rootPublicKey, 'history signer pinned root'),
            requiredCapability: 'membership-authorization',
            now: grant.createdAt,
            subjectIssuedAt: null,
            revokedCertificates: [],
            revokedDeviceIds: []
        });
        if (verified?.verified !== true) throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED', 'History sender certificate verification failed');
        return signingPublicKey;
    }

    async _assertGrantApproval(grant, context) {
        const header = currentProtocolGrantHeader(grant);
        const headerFields = Object.keys(header).sort();
        const expectedFields = [...GRANT_HEADER_FIELDS].sort();
        if (headerFields.length !== expectedFields.length
            || headerFields.some((field, index) => field !== expectedFields[index])) {
            throw new Error('[HistoryTransferManager] grant approval header field set is not exact');
        }
        const expected = {
            protocol: E2EE_PROTOCOL,
            serverProfileId: context.serverProfileId,
            transferKind: context.transferKind,
            roomId: context.roomId,
            requestId: context.requestId,
            senderDeviceId: grant.senderDeviceId,
            recipientDeviceId: context.recipientDeviceId,
            startEventId: context.startEventId,
            endEventId: context.endEventId,
            grantCiphertextDigest: await sha256Base64Url(grant.ciphertext),
            chunkIndex: grant.grantChunkIndex,
            chunkCount: grant.grantChunkCount
        };
        for (const [field, value] of Object.entries(expected)) {
            if (header[field] !== value) {
                throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED', `[HistoryTransferManager] grant approval header ${field} does not match this transfer`);
            }
        }
        const verified = await context.worker.verifyDeviceSignature({
            devicePublicKey: await this._authenticatedHistoricalSignerKey(grant),
            payload: grant.approvalHeader,
            signature: grant.approvalSignature
        });
        if (verified?.verified !== true) {
            throw new Error('[HistoryTransferManager] history transfer grant approval signature is invalid');
        }
        return header;
    }

    async importAvailableGrants(options = {}) {
        return await this._ownedCall(async () => {
            try {
                return await this._importAvailableGrants(options);
            } catch (error) {
                this._recordError(error);
                throw error;
            }
        });
    }

    async _importAvailableGrants({ roomId, transferKind, requestId, startEventId, endEventId } = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const normalizedTransferKind = requireTransferKind(transferKind);
        const normalizedRequestId = requireString(requestId, 'requestId');
        startEventId = startEventId === null ? null : requireSafeInteger(startEventId, 'startEventId', { min: 1 });
        endEventId = endEventId === null ? null : requireSafeInteger(endEventId, 'endEventId', { min: 1 });
        const grants = [];
        let fromChunkIndex = 0;
        for (;;) {
            const page = await this.getHistoryTransferGrants({
                roomId: normalizedRoomId,
                transferKind: normalizedTransferKind,
                requestId: normalizedRequestId,
                fromChunkIndex
            });
            if (page.length === 0) {
                break;
            }
            grants.push(...page);
            if (grants.length >= grants[0].grantChunkCount) {
                break;
            }
            const nextChunkIndex = page[page.length - 1].grantChunkIndex + 1;
            if (nextChunkIndex <= fromChunkIndex) {
                throw new Error('[HistoryTransferManager] history transfer grant page did not advance');
            }
            fromChunkIndex = nextChunkIndex;
        }
        for (const grant of grants) {
            currentProtocolGrantHeader(grant);
        }
        const grantSet = validateGrantSet(grants, { roomId: normalizedRoomId, transferKind: normalizedTransferKind });
        if (grantSet === null) {
            this._lastImportResult = Object.freeze({
                roomId: normalizedRoomId,
                transferKind: normalizedTransferKind,
                grantCount: 0,
                imported: Object.freeze({
                    roomId: normalizedRoomId,
                    importedCount: 0,
                    eventIds: Object.freeze([])
                })
            });
            return this._lastImportResult;
        }
        if (grantSet.requestId !== normalizedRequestId) {
            throw new Error('[HistoryTransferManager] history transfer grants belong to another request');
        }
        const { scope, worker } = this._identity();
        if (typeof worker.openDeviceSeal !== 'function') {
            throw new Error('[HistoryTransferManager] worker openDeviceSeal is required');
        }
        if (typeof worker.verifyDeviceSignature !== 'function') {
            throw new Error('[HistoryTransferManager] worker verifyDeviceSignature is required');
        }
        const openedChunks = [];
        const headers = [];
        for (const grant of grantSet.orderedGrants) {
            headers.push(await this._assertGrantApproval(grant, {
                worker,
                roomId: normalizedRoomId,
                transferKind: normalizedTransferKind,
                requestId: grantSet.requestId,
                startEventId,
                endEventId,
                recipientDeviceId: scope.deviceId,
                serverProfileId: scope.serverProfileId,
                chunkCount: grantSet.orderedGrants.length
            }));
            const opened = await worker.openDeviceSeal({
                recipientDeviceId: scope.deviceId,
                sealedPayload: grant.ciphertext
            });
            openedChunks.push(base64UrlDecode(requireString(opened.plaintext, 'opened.plaintext')));
        }
        const partitionCount = validateGrantPartitions(headers);
        const snapshotDigest = await sha256BytesBase64Url(concatenateBytes(openedChunks));
        if (headers.some((header) => header.snapshotDigest !== snapshotDigest)) {
            throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED',
                'The transferred history did not match what the other device sent, so nothing was imported. Ask the other device to send the history again.');
        }
        const records = [];
        for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
            const partitionChunks = openedChunks.filter((_chunk, index) => headers[index].partitionIndex === partitionIndex);
            const plaintext = new Uint8Array(partitionChunks.reduce((sum, bytes) => sum + bytes.byteLength, 0));
            let offset = 0;
            for (const bytes of partitionChunks) {
                plaintext.set(bytes, offset);
                offset += bytes.byteLength;
            }
            records.push(...validateGrantEnvelope(JSON.parse(new TextDecoder().decode(plaintext)), {
                requestId: grantSet.requestId,
                transferKind: normalizedTransferKind,
                roomId: normalizedRoomId
            }));
        }
        if (records.some((record) => {
            if (!Number.isSafeInteger(record.event?.eventId)) return true;
            if (startEventId !== null && record.event.eventId < startEventId) return true;
            return endEventId !== null && record.event.eventId > endEventId;
        })) {
            throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED', 'Transferred history is outside the approved range');
        }
        if (headers.some((header) => header.applicationEventCount !== records.length)) {
            throw new Error('[HistoryTransferManager] history transfer grant records do not match the approved application event count');
        }
        const applicationEventIdsDigest = await sha256Base64Url(JSON.stringify(records.map((record) => record.event.eventId)));
        if (headers.some((header) => header.applicationEventIdsDigest !== applicationEventIdsDigest)) {
            throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED', 'Transferred history does not match the approved event set');
        }
        const manager = this.getConversationCryptoManager();
        if (!manager || typeof manager.importDecryptedApplicationEventRecords !== 'function') {
            throw new Error('[HistoryTransferManager] ConversationCryptoManager history import API is unavailable');
        }
        const importedAt = new Date().toISOString();
        const imported = await manager.importDecryptedApplicationEventRecords({
            roomId: normalizedRoomId,
            records,
            provenance: Object.freeze({
                source: 'room-history-transfer',
                requestId: grantSet.requestId,
                transferKind: normalizedTransferKind,
                roomId: normalizedRoomId,
                grantIds: grantSet.grantIds,
                senderDeviceIds: grantSet.senderDeviceIds,
                importedAt
            })
        });
        this._lastImportResult = Object.freeze({
            roomId: normalizedRoomId,
            transferKind: normalizedTransferKind,
            grantCount: grants.length,
            imported
        });
        this._status = Object.freeze({ state: 'ready', message: 'Room-native encrypted history transfer is available.' });
        this._publish();
        return this._lastImportResult;
    }

    async rejectHistoryTransferRequest({ requestId, roomId, transferKind = 'member_history', failureReason } = {}) {
        if (failureReason !== null && !HISTORY_TRANSFER_SOURCE_REFUSAL_REASONS.includes(failureReason)) throw new Error('failureReason is not a history transfer source refusal');
        return await this._ownedCall(async (owner) => {
            const normalizedRoomId = requireString(roomId, 'roomId');
            const normalizedTransferKind = requireTransferKind(transferKind);
            const { scope } = this._identity();
            try {
                const data = await this._request('e2eeRejectRoomHistoryTransferRequest', {
                    ...this._base(scope),
                    requestId: requireString(requestId, 'requestId'),
                    transferKind: normalizedTransferKind,
                    roomId: normalizedRoomId,
                    deciderDeviceId: scope.deviceId,
                    failureReason
                }, RESPONSE_EVENTS.requestRejected, owner);
                return normalizeRequest(data.request);
            } catch (error) {
                this._recordError(error);
                throw error;
            }
        });
    }

    _refuseRecipient(request, reason) {
        this.logger.client.debug('[HistoryTransferManager] Receiving device verification refused', { roomId: request.roomId, requestId: request.requestId, requesterDeviceId: request.requesterDeviceId, reason });
        return historyTransferRefusal('E2EE_HISTORY_TRANSFER_RECIPIENT_KEY_UNVERIFIED', 'Could not verify the receiving device');
    }

    _refuseRecipientRoot(request, reason) {
        this.logger.client.debug('[HistoryTransferManager] Receiving device root verification refused', { roomId: request.roomId, requestId: request.requestId, requesterDeviceId: request.requesterDeviceId, reason });
        return historyTransferRefusal('E2EE_HISTORY_TRANSFER_RECIPIENT_ROOT_UNVERIFIED', 'The receiving device is not signed by its account identity on this device');
    }

    async _verifyRecipient(owner, request, requesterDevice) {
        if (request.recipientKeyHeader === null || request.recipientKeySignature === null) throw historyTransferRefusal('E2EE_HISTORY_TRANSFER_REAPPROVAL_REQUIRED', 'Request history again to verify the receiving device');
        const { scope, worker } = this._identity();
        let header;
        try { header = JSON.parse(new TextDecoder().decode(base64UrlDecode(request.recipientKeyHeader))); } catch (cause) {
            const error = this._refuseRecipient(request, 'header-json');
            error.cause = cause;
            throw error;
        }
        let identityAuthority;
        let device;
        if (this._removedRoom(request.roomId) !== null) {
            const authority = await this._untilOwnerRetires(owner, this.getDeviceIdentityManager().listOwnRootRevocations());
            if (authority.outcome === 'refused') return authority;
            identityAuthority = authority.value;
            device = { userId: requesterDevice.userId, deviceId: requesterDevice.deviceId, trustState: requesterDevice.trustState,
                deviceSigningPublicKey: requesterDevice.identityPublicKey,
                credential: normalizeDeviceCredential(decodeBase64UrlJson(requesterDevice.publicCredential, 'requesterDevice.publicCredential'), 'requesterDevice.credential') };
        } else {
            const authority = await this._untilOwnerRetires(owner, this.getMLSGroupManager().getRoomConversationMlsState(request.roomId));
            if (authority.outcome === 'refused') return authority;
            identityAuthority = requirePlainObject(authority.value.preparedContext?.identityAuthority, 'room identity authority');
            device = requireArray(identityAuthority.devices, 'room identity authority devices').find((entry) => entry.deviceId === request.requesterDeviceId);
        }
        const expected = { protocol: 'speakeasy-history-transfer-recipient-key-v1', serverProfileId: scope.serverProfileId, roomId: request.roomId, transferKind: request.transferKind, requesterDeviceId: request.requesterDeviceId, hpkePublicKey: requesterDevice.hpkePublicKey };
        const reason = recipientRefusalReason({ request, header, expected, device, userId: scope.userId });
        if (reason !== null) throw this._refuseRecipient(request, reason);
        const rootReason = await recipientRootRefusalReason({ worker, scope, request, device, identityAuthority });
        if (rootReason !== null) throw this._refuseRecipientRoot(request, rootReason);
        const result = await worker.verifyDeviceSignature({ devicePublicKey: device.deviceSigningPublicKey, payload: request.recipientKeyHeader, signature: request.recipientKeySignature });
        if (result.verified !== true) throw this._refuseRecipient(request, 'signature');
        return { outcome: 'verified', hpkePublicKey: header.hpkePublicKey };
    }
}

export default HistoryTransferManager;

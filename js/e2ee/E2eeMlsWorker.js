import initWasm, {
    applyRoomConversationMlsCommit,
    assertDeviceStored,
    createDevice,
    createLinkedDeviceCredential,
    stageDecryptApplicationEvents,
    finalizeStagedDecryptBatch,
    discardStagedDecryptBatch,
    encryptApplicationEvent,
    exportRoomConversationSecret,
    exportRoomMediaEpoch,
    getDeviceRootKeyStatus,
    listStoredDevices,
    getOwnRoomAdmissionAuthorizationSignerCertificateChain,
    hasGroupState,
    importLinkedDeviceCredential,
    initializeProfileStorage,
    migrateProfileRecordsToV3,
    retireRoomConversationMlsEpochs,
    prepareRoomConversationMlsBootstrap,
    prepareRoomConversationMlsExternalJoin,
    prepareRoomConversationMlsRemovalCommit,
    proposeRoomConversationMlsSelfRemove,
    stageRoomConversationMlsSelectedProposalCommit,
    stageRoomConversationMlsDirectRemoveNoCache,
    stageRoomConversationMlsSelfUpdate,
    finalizeRoomConversationMlsStagedCommit,
    discardRoomConversationMlsStagedCommit,
    finalizeRoomConversationMlsPendingState,
    discardRoomConversationMlsPendingState,
    listPendingRoomConversationMlsStates,
    observeRoomConversationMlsGroup,
    publishRoomConversationMlsExternalJoinInfo,
    openDeviceSeal,
    sealToDevice,
    signDevicePayload,
    verifyDeviceSignature,
    canonicalizeRoomAdmissionAuthorization,
    verifyRoomAdmissionAuthorization,
    getPinnedUserRoot,
    pinUserRootIfAbsent,
    applyVerifiedRootRotationToPin,
    replacePinnedUserRoot,
    generateUserRootIdentity,
    createRootDelegationCertificate,
    createRootDelegationCertificateWithStoredRoot,
    verifyRootDelegationChain,
    createRootRevocation,
    createRootRevocationWithDevice,
    verifyRootRevocation,
    createRootRotation,
    verifyRootRotation,
    canonicalizeRootDelegationCertificate,
    canonicalizeRootRevocation,
    canonicalizeRootRotation,
    generateRootRecoveryPhrase,
    sealRootEscrow,
    sealRootEscrowWithStoredRoot,
    createRootEscrowEnrollment,
    createRootEscrowEnrollmentWithStoredRoot,
    verifyRootEscrowEnrollment,
    canonicalizeRootEscrowEnvelope,
    openRootEscrow,
    restoreReplacementDevice as wasmRestoreReplacementDevice,
    retireRoomConversationMlsStateForMembershipLoss,
    compareRoomConversationMlsGroupContext,
    detachRoomConversationMlsState,
    startOpaqueRecoveryRegistration as wasmStartOpaqueRecoveryRegistration,
    finishOpaqueRecoveryRegistration as wasmFinishOpaqueRecoveryRegistration,
    startOpaqueRecoveryLogin as wasmStartOpaqueRecoveryLogin,
    finishOpaqueRecoveryLogin as wasmFinishOpaqueRecoveryLogin
} from './wasm/speakeasy_e2ee_mls.js';
import {
    E2EE_DB_NAME as DB_NAME,
    E2EE_DB_VERSION as DB_VERSION,
    E2EE_SET_ASIDE_RECORD_STORE as SET_ASIDE_RECORD_STORE_NAME,
    E2EE_ENCRYPTED_RECORD_STORE as ENCRYPTED_RECORD_STORE_NAME,
    E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE as ENCRYPTED_CONVERSATION_CACHE_STORE_NAME,
    E2EE_ENCRYPTED_RECOVERY_RECORD_STORE as ENCRYPTED_RECOVERY_RECORD_STORE_NAME
} from './e2eeStorageSchema.js';
import { createRecoveryAttempt, readRecoveryAttempt as validateRecoveryAttempt, projectRecoveryAttempt } from './recoveryAttemptJournal.js';
import { createTrustedRootPinLedger, assertPinRowsUnchanged } from './workerTrustedRootPins.js';

const ENCRYPTED_RECORD_VERSION = 'speakeasy-e2ee-profile-record-v1';

import { defineRecordKind, readRecord, ValidationRefusal } from './clientRecordContract.js';
import { registerConversationCacheRecordKinds, RAW_DECRYPT_RECEIPT_VERSION } from './conversationCacheRecordContract.js';
const readConversationCacheRecord = registerConversationCacheRecordKinds({ defineRecordKind, readRecord, ValidationRefusal });

const METHOD_TABLE = Object.freeze({
    initializeProfileStorage,
    retireRoomConversationMlsEpochs,
    readRecoveryAttempt,
    transitionRecoveryAttempt,
    assertDeviceStored,
    getDeviceRootKeyStatus,
    listStoredDevices,
    getOwnRoomAdmissionAuthorizationSignerCertificateChain,
    createDevice,
    createLinkedDeviceCredential,
    importLinkedDeviceCredential,
    hasGroupState,
    prepareRoomConversationMlsBootstrap,
    prepareRoomConversationMlsExternalJoin,
    prepareRoomConversationMlsRemovalCommit,
    proposeRoomConversationMlsSelfRemove,
    stageRoomConversationMlsSelectedProposalCommit,
    stageRoomConversationMlsDirectRemoveNoCache,
    stageRoomConversationMlsSelfUpdate,
    finalizeRoomConversationMlsStagedCommit,
    discardRoomConversationMlsStagedCommit,
    finalizeRoomConversationMlsPendingState,
    discardRoomConversationMlsPendingState,
    listPendingRoomConversationMlsStates,
    observeRoomConversationMlsGroup,
    publishRoomConversationMlsExternalJoinInfo,
    applyRoomConversationMlsCommit,
    encryptApplicationEvent,
    decryptApplicationEvents,
    listRoomEncryptionEvidence,
    readEncryptedProfileRecords,
    writeEncryptedProfileRecords,
    readEncryptedConversationCacheRecords,
    setAsideEncryptedConversationCacheRecord,
    listEncryptedConversationCacheRecordKeys,
    writeEncryptedConversationCacheRecords,
    exportRoomConversationSecret,
    exportRoomMediaEpoch,
    sealToDevice,
    openDeviceSeal,
    signDevicePayload,
    verifyDeviceSignature,
    canonicalizeRoomAdmissionAuthorization,
    verifyRoomAdmissionAuthorization,
    getPinnedUserRoot,
    pinUserRootIfAbsent,
    applyVerifiedRootRotationToPin,
    replacePinnedUserRoot,
    generateUserRootIdentity,
    createRootDelegationCertificate,
    createRootDelegationCertificateWithStoredRoot,
    verifyRootDelegationChain,
    createRootRevocation,
    createRootRevocationWithDevice,
    verifyRootRevocation,
    createRootRotation,
    verifyRootRotation,
    canonicalizeRootDelegationCertificate,
    canonicalizeRootRevocation,
    canonicalizeRootRotation,
    generateRootRecoveryPhrase,
    sealRootEscrow,
    sealRootEscrowWithStoredRoot,
    createRootEscrowEnrollment,
    createRootEscrowEnrollmentWithStoredRoot,
    verifyRootEscrowEnrollment,
    canonicalizeRootEscrowEnvelope,
    openRootEscrow,
    retireRoomConversationMlsStateForMembershipLoss,
    compareRoomConversationMlsGroupContext,
    detachRoomConversationMlsState,
    startOpaqueRecoveryRegistration,
    finishOpaqueRecoveryRegistration,
    startOpaqueRecoveryLogin,
    finishOpaqueRecoveryLogin,
    activateRecoveryKey,
    abortPendingRecoveryKey,
    hasRecoveryKey,
    destroyRecoveryKey,
    encryptRecoveryBackup,
    encryptRecoveryHistoryRecords,
    decryptRecoveryHistoryRecords,
    decryptRecoveryBackup,
    compactRecoveryBackup,
    restoreReplacementDevice,
    prepareRecoveryUserKey
});
const PROFILE_STORAGE_CHANGE_METHODS = new Set([
    'createDevice',
    'importLinkedDeviceCredential',
    'restoreReplacementDevice',
    'prepareRoomConversationMlsBootstrap',
    'prepareRoomConversationMlsExternalJoin',
    'prepareRoomConversationMlsRemovalCommit',
    'stageRoomConversationMlsSelectedProposalCommit',
    'stageRoomConversationMlsDirectRemoveNoCache',
    'stageRoomConversationMlsSelfUpdate',
    'finalizeRoomConversationMlsStagedCommit',
    'discardRoomConversationMlsStagedCommit',
    'finalizeRoomConversationMlsPendingState',
    'discardRoomConversationMlsPendingState',
    'observeRoomConversationMlsGroup',
    'publishRoomConversationMlsExternalJoinInfo',
    'applyRoomConversationMlsCommit',
    'exportRoomConversationSecret',
    'exportRoomMediaEpoch',
    'encryptApplicationEvent',
    'verifyRoomAdmissionAuthorization',
    'pinUserRootIfAbsent',
    'applyVerifiedRootRotationToPin',
    'replacePinnedUserRoot',
    'retireRoomConversationMlsEpochs',
    'retireRoomConversationMlsStateForMembershipLoss',
    'detachRoomConversationMlsState'
]);
const NATIVE_MLS_PROFILE_RECORD_KINDS = Object.freeze([
    'device-core',
    'device-mls-group-state',
    'device-mls-epoch',
    'device-room-conversation-group',
    'device-detached-room-conversation-group',
    'pending-room-conversation-mls',
    'user-trusted-root-history-v2',
    'device-room-root-boundary'
]);
const NATIVE_MLS_PROFILE_RECORD_KIND_SET = new Set(NATIVE_MLS_PROFILE_RECORD_KINDS);
const NATIVE_MLS_PROFILE_RECORD_KEY_PREFIXES = Object.freeze([
    'device:',
    'pending-room-conversation-mls:',
    'user-trusted-root:'
]);
const KEYED_PROFILE_RECORD_VERSION = 'speakeasy-e2ee-keyed-profile-record-v3';
const MIGRATABLE_KEYED_PROFILE_RECORD_VERSION = 'speakeasy-e2ee-keyed-profile-record-v2';
const LEGACY_KEYED_PROFILE_RECORD_VERSION = 'speakeasy-e2ee-keyed-profile-record-v1';
const RECOVERY_KEY_HANDLE_PREFIX = 'speakeasy-recovery-key';
const RAW_DECRYPT_RECEIPT_KEY_PREFIX = 'mls-raw-decrypt-receipt:';

const RECOVERY_BACKUP_VERSION = 'speakeasy-recovery-payload-v1';
const RECOVERY_PROTOCOL = 'speakeasy-recovery-v1';
const RECOVERY_AEAD_LABEL = new TextEncoder().encode('speakeasy-recovery-backup-aead-key-v1');
const COMPACT_RECOVERY_BACKUP_FIELDS = Object.freeze([
    'backupPlaintext',
    'compactedAt',
    'deletedAttachmentIds',
    'deletedHistoryEventIds'
]);
const ENCRYPT_RECOVERY_BACKUP_FIELDS = Object.freeze([
    'backupMetadata',
    'backupPlaintext',
    'recoveryKeyHandle',
    'serverProfileId',
    'userId'
]);
const DECRYPT_RECOVERY_BACKUP_FIELDS = Object.freeze([
    'backupCiphertext',
    'backupMetadata',
    'recoveryKeyHandle',
    'serverProfileId',
    'userId'
]);
const RECOVERY_BACKUP_PLAINTEXT_FIELDS = Object.freeze([
    'contents',
    'createdAt',
    'payloadVersion',
    'recoveryGeneration',
    'serverProfileId',
    'sourceDeviceId',
    'userId'
]);
const RECOVERY_BACKUP_CONTENT_FIELDS = Object.freeze([
    'attachmentKeys',
    'mlsGroupState',
    'retainedEncryptedHistory',
    'userIdentityDeviceState'
]);
const FORBIDDEN_RECOVERY_PLAINTEXT_KEYS = new Set([
    'mediasecret',
    'mediasecrets',
    'mediasessionsecret',
    'mediasessionsecrets'
]);

function requireString(value, fieldName) {
    if (typeof value !== 'string') {
        throw { code: 'invalid_request', message: `${fieldName} is required` };
    }
    const normalized = value;
    if (!normalized) {
        throw { code: 'invalid_request', message: `${fieldName} is required` };
    }
    return normalized;
}

function requireSafeInteger(value, fieldName, min = 0) {
    if (!Number.isSafeInteger(value) || value < min) {
        throw { code: 'invalid_request', message: `${fieldName} must be a safe integer` };
    }
    return value;
}

function requirePlainRecoveryObject(value, fieldName) {
    if (!isPlainObject(value)) {
        throw { code: 'invalid_request', message: `${fieldName} must be an object` };
    }
    return value;
}

function requireExactRecoveryObject(value, fields, fieldName) {
    requirePlainRecoveryObject(value, fieldName);
    const actual = Object.keys(value).sort();
    const expected = [...fields].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw { code: 'invalid_request', message: `${fieldName} shape is invalid` };
    }
    return value;
}

function requireRecoveryArray(value, fieldName) {
    if (!Array.isArray(value)) {
        throw { code: 'invalid_request', message: `${fieldName} must be an array` };
    }
    return value;
}

function requireStringSet(values, fieldName) {
    const set = new Set();
    for (const value of requireRecoveryArray(values, fieldName)) {
        const normalized = requireString(value, `${fieldName}[]`);
        if (set.has(normalized)) {
            throw { code: 'invalid_request', message: `${fieldName} must not contain duplicates` };
        }
        set.add(normalized);
    }
    return set;
}

function normalizeRecoveryPlaintextKey(key) {
    return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function assertNoForbiddenRecoveryPlaintextKeys(value, fieldName) {
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            assertNoForbiddenRecoveryPlaintextKeys(value[index], `${fieldName}[${index}]`);
        }
        return;
    }
    if (!isPlainObject(value)) {
        return;
    }
    for (const [key, child] of Object.entries(value)) {
        const normalizedKey = normalizeRecoveryPlaintextKey(key);
        if (FORBIDDEN_RECOVERY_PLAINTEXT_KEYS.has(normalizedKey)) {
            throw { code: 'invalid_request', message: `${fieldName}.${key} is not allowed in recovery backups` };
        }
        assertNoForbiddenRecoveryPlaintextKeys(child, `${fieldName}.${key}`);
    }
}

function normalizeRecoveryBackupPlaintext(value, fieldName) {
    const backupPlaintext = requireExactRecoveryObject(value, RECOVERY_BACKUP_PLAINTEXT_FIELDS, fieldName);
    if (requireString(backupPlaintext.payloadVersion, `${fieldName}.payloadVersion`) !== RECOVERY_BACKUP_VERSION) {
        throw { code: 'invalid_request', message: `${fieldName}.payloadVersion is not supported` };
    }
    requireString(backupPlaintext.createdAt, `${fieldName}.createdAt`);
    requireString(backupPlaintext.serverProfileId, `${fieldName}.serverProfileId`);
    requireString(backupPlaintext.userId, `${fieldName}.userId`);
    requireString(backupPlaintext.sourceDeviceId, `${fieldName}.sourceDeviceId`);
    requireSafeInteger(backupPlaintext.recoveryGeneration, `${fieldName}.recoveryGeneration`, 1);
    const contents = requireExactRecoveryObject(backupPlaintext.contents, RECOVERY_BACKUP_CONTENT_FIELDS, `${fieldName}.contents`);
    requirePlainRecoveryObject(contents.userIdentityDeviceState, `${fieldName}.contents.userIdentityDeviceState`);
    const mlsGroupState = requireRecoveryArray(contents.mlsGroupState, `${fieldName}.contents.mlsGroupState`);
    if (mlsGroupState.length !== 0) {
        throw { code: 'invalid_request', message: `${fieldName}.contents.mlsGroupState must be empty` };
    }
    requireRecoveryArray(contents.attachmentKeys, `${fieldName}.contents.attachmentKeys`);
    requireRecoveryArray(contents.retainedEncryptedHistory, `${fieldName}.contents.retainedEncryptedHistory`);
    assertNoForbiddenRecoveryPlaintextKeys(backupPlaintext, fieldName);
    return backupPlaintext;
}

function requireBase64Url(value, fieldName) {
    const normalized = requireString(value, fieldName);
    if (normalized.includes('=') || normalized.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
        throw { code: 'invalid_request', message: `${fieldName} must be unpadded base64url` };
    }
    return normalized;
}

function bytesToBinary(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        const slice = bytes.subarray(offset, offset + 0x8000);
        binary += String.fromCharCode(...slice);
    }
    return binary;
}

function binaryToBytes(binary) {
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

function encodeBase64UrlBytes(bytes) {
    return btoa(bytesToBinary(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64UrlBytes(value, fieldName) {
    const normalized = requireBase64Url(value, fieldName);
    const padded = normalized.replace(/-/g, '+').replace(/_/g, '/').padEnd(
        Math.ceil(normalized.length / 4) * 4,
        '='
    );
    return binaryToBytes(atob(padded));
}

async function sha256Base64Url(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return encodeBase64UrlBytes(new Uint8Array(digest));
}

function canonicalRecoveryMetadata(metadata) {
    requirePlainRecoveryObject(metadata, 'backupMetadata');
    const canonical = {
        recoveryProtocol: requireString(metadata.recoveryProtocol, 'backupMetadata.recoveryProtocol'),
        serverProfileId: requireString(metadata.serverProfileId, 'backupMetadata.serverProfileId'),
        recordId: requireString(metadata.recordId, 'backupMetadata.recordId'),
        recoveryGeneration: requireSafeInteger(metadata.recoveryGeneration, 'backupMetadata.recoveryGeneration', 1),
        recoveryMode: requireString(metadata.recoveryMode, 'backupMetadata.recoveryMode'),
        backupNonce: requireBase64Url(metadata.backupNonce, 'backupMetadata.backupNonce')
    };
    if (canonical.recoveryProtocol !== RECOVERY_PROTOCOL) {
        throw { code: 'invalid_request', message: 'backupMetadata.recoveryProtocol is not supported' };
    }
    return JSON.stringify(canonical);
}

async function deriveRecoveryAesKey({ recoveryKeyHandle, serverProfileId, userId, backupMetadata }) {
    const recoveryKey = requireRecoveryKeyHandle({
        recoveryKeyHandle,
        serverProfileId,
        userId,
        recordId: requireString(backupMetadata?.recordId, 'backupMetadata.recordId')
    });
    const exportKeyBytes = decodeBase64UrlBytes(recoveryKey.opaqueExportKey, 'recoveryKeyHandle.exportKey');
    const keyMaterial = await crypto.subtle.importKey(
        'raw',
        exportKeyBytes,
        'HKDF',
        false,
        ['deriveKey']
    );
    const salt = new TextEncoder().encode(canonicalRecoveryMetadata(backupMetadata));
    return await crypto.subtle.deriveKey(
        {
            name: 'HKDF',
            hash: 'SHA-256',
            salt,
            info: RECOVERY_AEAD_LABEL
        },
        keyMaterial,
        {
            name: 'AES-GCM',
            length: 256
        },
        false,
        ['encrypt', 'decrypt']
    );
}

function startOpaqueRecoveryRegistration(payload) {
    requirePlainRecoveryObject(payload, 'startOpaqueRecoveryRegistration payload');
    return wasmStartOpaqueRecoveryRegistration(payload);
}

function finishOpaqueRecoveryRegistration(payload) {
    requirePlainRecoveryObject(payload, 'finishOpaqueRecoveryRegistration payload');
    const result = wasmFinishOpaqueRecoveryRegistration({
        recoverySecret: requireString(payload.recoverySecret, 'recoverySecret'),
        clientRegistrationState: requireBase64Url(payload.clientRegistrationState, 'clientRegistrationState'),
        registrationResponse: requireBase64Url(payload.registrationResponse, 'registrationResponse')
    });
    const opaqueExportKey = requireBase64Url(result.opaqueExportKey, 'opaqueExportKey');
    const exportKeyLength = opaqueExportKey.length;
    const pendingRecoveryKeyHandle = createPendingRecoveryKeyHandle({
        serverProfileId: requireString(payload.serverProfileId, 'serverProfileId'),
        userId: requireString(payload.userId, 'userId'),
        opaqueExportKey
    });
    const { opaqueExportKey: _strippedOpaqueExportKey, ...publicResult } = result;
    return {
        ...publicResult,
        exportKeyLength,
        pendingRecoveryKeyHandle
    };
}

function startOpaqueRecoveryLogin(payload) {
    requirePlainRecoveryObject(payload, 'startOpaqueRecoveryLogin payload');
    return wasmStartOpaqueRecoveryLogin(payload);
}

function finishOpaqueRecoveryLogin(payload) {
    requirePlainRecoveryObject(payload, 'finishOpaqueRecoveryLogin payload');
    const result = wasmFinishOpaqueRecoveryLogin({
        recoverySecret: requireString(payload.recoverySecret, 'recoverySecret'),
        clientLoginState: requireBase64Url(payload.clientLoginState, 'clientLoginState'),
        credentialResponse: requireBase64Url(payload.credentialResponse, 'credentialResponse')
    });
    const opaqueExportKey = requireBase64Url(result.opaqueExportKey, 'opaqueExportKey');
    const exportKeyLength = opaqueExportKey.length;
    const pendingRecoveryKeyHandle = createPendingRecoveryKeyHandle({
        serverProfileId: requireString(payload.serverProfileId, 'serverProfileId'),
        userId: requireString(payload.userId, 'userId'),
        opaqueExportKey
    });
    const { opaqueExportKey: _strippedOpaqueExportKey, ...publicResult } = result;
    return {
        ...publicResult,
        exportKeyLength,
        pendingRecoveryKeyHandle
    };
}

async function activateRecoveryKey(payload) {
    requireExactRecoveryObject(
        payload,
        ['pendingRecoveryKeyHandle', 'recordId', 'serverProfileId', 'userId'],
        'activateRecoveryKey payload'
    );
    const pendingRecoveryKeyHandle = requireString(
        payload.pendingRecoveryKeyHandle,
        'pendingRecoveryKeyHandle'
    );
    const serverProfileId = requireString(payload.serverProfileId, 'serverProfileId');
    const userId = requireString(payload.userId, 'userId');
    const recordId = requireString(payload.recordId, 'recordId');
    const pending = recoveryKeyHandles.get(pendingRecoveryKeyHandle);
    if (!pending) {
        throw { code: 'missing_recovery_key_handle', message: 'pending worker recovery key handle is not available' };
    }
    if (pending.status !== 'pending') {
        throw { code: 'invalid_recovery_key_state', message: 'recovery key handle is not pending' };
    }
    if (pending.serverProfileId !== serverProfileId || pending.userId !== userId) {
        throw { code: 'invalid_request', message: 'pending recovery key handle scope does not match' };
    }
    const scope = activeProfilePayload();
    if (scope.serverProfileId !== serverProfileId || scope.profileStorageId !== pending.profileStorageId) {
        throw { code: 'invalid_request', message: 'pending recovery key handle profile does not match' };
    }
    const attempt = await loadRecoveryAttempt(userId);
    if (attempt.status === 'custody-unavailable') throw attempt;
    recoveryKeyHandles.set(pendingRecoveryKeyHandle, {
        ...pending,
        status: 'active',
        recordId
    });
    const existing = attempt.keys.find(key => key.keyId === pending.keyId);
    if (existing) existing.recordId = recordId;
    else attempt.keys.push({ keyId: pending.keyId, recordId, opaqueExportKey: pending.opaqueExportKey });
    await storeRecoveryAttempt(attempt);
    recoveryKeyRegistryVersion += 1;
    return {
        activated: true,
        recoveryKeyHandle: pendingRecoveryKeyHandle,
        recordId
    };
}

function abortPendingRecoveryKey(payload) {
    requireExactRecoveryObject(
        payload,
        ['pendingRecoveryKeyHandle', 'serverProfileId', 'userId'],
        'abortPendingRecoveryKey payload'
    );
    const pendingRecoveryKeyHandle = requireString(
        payload.pendingRecoveryKeyHandle,
        'pendingRecoveryKeyHandle'
    );
    const pending = recoveryKeyHandles.get(pendingRecoveryKeyHandle);
    if (!pending) {
        throw { code: 'missing_recovery_key_handle', message: 'pending worker recovery key handle is not available' };
    }
    if (pending.status !== 'pending') {
        throw { code: 'invalid_recovery_key_state', message: 'recovery key handle is not pending' };
    }
    if (
        pending.serverProfileId !== requireString(payload.serverProfileId, 'serverProfileId')
        || pending.userId !== requireString(payload.userId, 'userId')
    ) {
        throw { code: 'invalid_request', message: 'pending recovery key handle scope does not match' };
    }
    recoveryKeyHandles.delete(pendingRecoveryKeyHandle);
    recoveryKeyRegistryVersion += 1;
    return { aborted: true };
}

async function hasRecoveryKey(payload) {
    requireExactRecoveryObject(payload, ['recordId', 'serverProfileId', 'userId'], 'hasRecoveryKey payload');
    cacheRecoveryAttemptKeys(await loadRecoveryAttempt(payload.userId));
    const serverProfileId = requireString(payload.serverProfileId, 'serverProfileId');
    const userId = requireString(payload.userId, 'userId');
    const recordId = requireString(payload.recordId, 'recordId');
    const scope = activeProfilePayload();
    for (const [recoveryKeyHandle, key] of recoveryKeyHandles.entries()) {
        if (
            key.status === 'active'
            && key.serverProfileId === serverProfileId
            && key.profileStorageId === scope.profileStorageId
            && key.userId === userId
            && key.recordId === recordId
        ) {
            return { available: true, recoveryKeyHandle, recordId };
        }
    }
    return { available: false, recoveryKeyHandle: null, recordId };
}

function destroyRecoveryKey(payload) {
    requirePlainRecoveryObject(payload, 'destroyRecoveryKey payload');
    if (typeof payload.recoveryKeyHandle === 'string' && payload.recoveryKeyHandle.trim()) {
        const destroyed = recoveryKeyHandles.delete(payload.recoveryKeyHandle);
        if (destroyed) {
            recoveryKeyRegistryVersion += 1;
        }
        return { destroyed: true };
    }
    const serverProfileId = requireString(payload.serverProfileId, 'serverProfileId');
    const userId = requireString(payload.userId, 'userId');
    let destroyedCount = 0;
    for (const [recoveryKeyHandle, key] of recoveryKeyHandles.entries()) {
        if (key.serverProfileId === serverProfileId && key.userId === userId) {
            recoveryKeyHandles.delete(recoveryKeyHandle);
            destroyedCount += 1;
        }
    }
    if (destroyedCount > 0) {
        recoveryKeyRegistryVersion += 1;
    }
    return { destroyed: true, destroyedCount };
}

async function encryptRecoveryBackup(payload) {
    requireExactRecoveryObject(payload, ENCRYPT_RECOVERY_BACKUP_FIELDS, 'encryptRecoveryBackup payload');
    const backupPlaintext = normalizeRecoveryBackupPlaintext(payload.backupPlaintext, 'backupPlaintext');
    const backupMetadata = requirePlainRecoveryObject(payload.backupMetadata, 'backupMetadata');
    const nonce = decodeBase64UrlBytes(backupMetadata.backupNonce, 'backupMetadata.backupNonce');
    const key = await deriveRecoveryAesKey({
        recoveryKeyHandle: payload.recoveryKeyHandle,
        serverProfileId: payload.serverProfileId,
        userId: payload.userId,
        backupMetadata
    });
    const aadBytes = new TextEncoder().encode(canonicalRecoveryMetadata(backupMetadata));
    const plaintextBytes = new TextEncoder().encode(JSON.stringify(backupPlaintext));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
        {
            name: 'AES-GCM',
            iv: nonce,
            additionalData: aadBytes,
            tagLength: 128
        },
        key,
        plaintextBytes
    ));
    return {
        backupCiphertext: encodeBase64UrlBytes(ciphertext),
        ciphertextSha256: await sha256Base64Url(ciphertext),
        aadSha256: await sha256Base64Url(aadBytes)
    };
}

async function decryptRecoveryBackup(payload) {
    requireExactRecoveryObject(payload, DECRYPT_RECOVERY_BACKUP_FIELDS, 'decryptRecoveryBackup payload');
    const backupMetadata = requirePlainRecoveryObject(payload.backupMetadata, 'backupMetadata');
    const backupCiphertext = decodeBase64UrlBytes(payload.backupCiphertext, 'backupCiphertext');
    const key = await deriveRecoveryAesKey({
        recoveryKeyHandle: payload.recoveryKeyHandle,
        serverProfileId: payload.serverProfileId,
        userId: payload.userId,
        backupMetadata
    });
    const aadBytes = new TextEncoder().encode(canonicalRecoveryMetadata(backupMetadata));
    let plaintextBytes;
    try {
        plaintextBytes = new Uint8Array(await crypto.subtle.decrypt(
            {
                name: 'AES-GCM',
                iv: decodeBase64UrlBytes(backupMetadata.backupNonce, 'backupMetadata.backupNonce'),
                additionalData: aadBytes,
                tagLength: 128
            },
            key,
            backupCiphertext
        ));
    } catch {
        throw { code: 'recovery_backup_decrypt_failed', message: 'recovery backup decryption failed' };
    }
    const backupPlaintext = JSON.parse(new TextDecoder().decode(plaintextBytes));
    normalizeRecoveryBackupPlaintext(backupPlaintext, 'backupPlaintext');
    return { backupPlaintext };
}

async function deriveRecoveryHistoryKey(payload) {
    const recoveryKey = requireRecoveryKeyHandle(payload);
    const material = await crypto.subtle.importKey('raw',
        decodeBase64UrlBytes(recoveryKey.opaqueExportKey, 'opaqueExportKey'), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({
        name: 'HKDF', hash: 'SHA-256',
        salt: new TextEncoder().encode(JSON.stringify({
            recoveryProtocol: RECOVERY_PROTOCOL,
            serverProfileId: payload.serverProfileId,
            recordId: payload.recordId
        })),
        info: new TextEncoder().encode('speakeasy-recovery-history-aead-key-v1')
    }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

function recoveryHistoryAad(payload, eventId) {
    return new TextEncoder().encode(JSON.stringify({
        protocol: 'speakeasy-recovery-history-v1',
        serverProfileId: payload.serverProfileId,
        userId: payload.userId,
        recordId: payload.recordId,
        roomId: requireString(payload.roomId, 'roomId'),
        eventId: requireSafeInteger(eventId, 'eventId', 1)
    }));
}

async function encryptRecoveryHistoryRecords(payload) {
    requireExactRecoveryObject(payload,
        ['serverProfileId', 'userId', 'recordId', 'recoveryKeyHandle', 'roomId', 'records'],
        'encryptRecoveryHistoryRecords payload');
    requireRecoveryArray(payload.records, 'records');
    const key = await deriveRecoveryHistoryKey(payload);
    const rows = [];
    for (const entry of payload.records) {
        requireExactRecoveryObject(entry, ['eventId', 'record'], 'history record');
        requireSafeInteger(entry.eventId, 'eventId', 1);
        requirePlainRecoveryObject(entry.record, 'record');
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = new Uint8Array(await crypto.subtle.encrypt({
            name: 'AES-GCM', iv: nonce, additionalData: recoveryHistoryAad(payload, entry.eventId), tagLength: 128
        }, key, new TextEncoder().encode(JSON.stringify(entry.record))));
        rows.push({ eventId: entry.eventId, nonce: encodeBase64UrlBytes(nonce),
            ciphertext: encodeBase64UrlBytes(ciphertext), ciphertextSha256: await sha256Base64Url(ciphertext) });
    }
    return { rows };
}

async function decryptRecoveryHistoryRecords(payload) {
    requireExactRecoveryObject(payload,
        ['serverProfileId', 'userId', 'recordId', 'recoveryKeyHandle', 'roomId', 'rows'],
        'decryptRecoveryHistoryRecords payload');
    requireRecoveryArray(payload.rows, 'rows');
    const key = await deriveRecoveryHistoryKey(payload);
    const records = [];
    for (const row of payload.rows) {
        requireExactRecoveryObject(row, ['eventId', 'nonce', 'ciphertext', 'ciphertextSha256'], 'history row');
        requireSafeInteger(row.eventId, 'eventId', 1);
        try {
            const nonce = decodeBase64UrlBytes(row.nonce, 'nonce');
            const ciphertext = decodeBase64UrlBytes(row.ciphertext, 'ciphertext');
            if (nonce.length !== 12 || await sha256Base64Url(ciphertext) !== row.ciphertextSha256) {
                throw new Error('history ciphertext integrity mismatch');
            }
            const plaintext = await crypto.subtle.decrypt({
                name: 'AES-GCM', iv: nonce, additionalData: recoveryHistoryAad(payload, row.eventId), tagLength: 128
            }, key, ciphertext);
            const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
            requirePlainRecoveryObject(record, 'record');
            records.push({ eventId: row.eventId, record });
        } catch {
            throw { code: 'recovery_history_decrypt_failed', message: 'recovery history decryption failed' };
        }
    }
    return { records };
}

function compactRecoveryBackup(payload) {
    requireExactRecoveryObject(payload, COMPACT_RECOVERY_BACKUP_FIELDS, 'compactRecoveryBackup payload');
    const backupPlaintext = normalizeRecoveryBackupPlaintext(payload.backupPlaintext, 'backupPlaintext');
    const compactedAt = requireString(payload.compactedAt, 'compactedAt');
    const deletedHistoryEventIds = requireStringSet(payload.deletedHistoryEventIds, 'deletedHistoryEventIds');
    const deletedAttachmentIds = requireStringSet(payload.deletedAttachmentIds, 'deletedAttachmentIds');
    const retainedEncryptedHistory = backupPlaintext.contents.retainedEncryptedHistory.filter((entry, index) => {
        requirePlainRecoveryObject(entry, `retainedEncryptedHistory[${index}]`);
        const eventId = requireString(entry.eventId, `retainedEncryptedHistory[${index}].eventId`);
        return !deletedHistoryEventIds.has(eventId);
    });
    const attachmentKeys = backupPlaintext.contents.attachmentKeys.filter((entry, index) => {
        requirePlainRecoveryObject(entry, `attachmentKeys[${index}]`);
        const attachmentId = requireString(entry.attachmentId, `attachmentKeys[${index}].attachmentId`);
        return !deletedAttachmentIds.has(attachmentId);
    });
    const compactedPlaintext = {
        ...backupPlaintext,
        contents: {
            ...backupPlaintext.contents,
            attachmentKeys,
            retainedEncryptedHistory
        }
    };
    assertNoForbiddenRecoveryPlaintextKeys(compactedPlaintext, 'compactedPlaintext');
    return {
        backupPlaintext: compactedPlaintext,
        compactedAt,
        purgedHistoryCount: backupPlaintext.contents.retainedEncryptedHistory.length - retainedEncryptedHistory.length,
        purgedAttachmentKeyCount: backupPlaintext.contents.attachmentKeys.length - attachmentKeys.length
    };
}

function restoreReplacementDevice(payload) {
    return wasmRestoreReplacementDevice(payload);
}

function prepareRecoveryUserKey(payload) {
    requirePlainRecoveryObject(payload, 'prepareRecoveryUserKey payload');
    const identityKeyMode = requireString(payload.identityKeyMode, 'identityKeyMode');
    if (identityKeyMode !== 'preserve_user_key' && identityKeyMode !== 'rotate_user_key') {
        throw { code: 'invalid_request', message: 'identityKeyMode is not supported' };
    }
    const rotationAccessBehavior = requireString(payload.rotationAccessBehavior, 'rotationAccessBehavior');
    if (rotationAccessBehavior !== 'restore_then_rekey' && rotationAccessBehavior !== 'require_readd') {
        throw { code: 'invalid_request', message: 'rotationAccessBehavior is not supported' };
    }
    return {
        identityKeyMode,
        rotationAccessBehavior,
        supported: true,
        requiresHistoryReadd: identityKeyMode === 'rotate_user_key' && rotationAccessBehavior === 'require_readd',
        requiresPostRecoveryRekey: rotationAccessBehavior === 'restore_then_rekey'
    };
}

let wasmReady = null;
let dbReady = null;
let activeProfileStorage = null;
let trustedRootPinLedger = createTrustedRootPinLedger();
let workerOperationQueue = Promise.resolve();
let workerOperationQueueDepth = 0;
let activeOperationDiagnostics = null;
let deferredStorageAccessCount = 0;
const recoveryKeyHandles = new Map();
let recoveryKeyRegistryVersion = 0;

function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        return performance.now();
    }
    return Date.now();
}

function roundMs(value) {
    return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
}

function profileStorageSnapshot() {
    if (!activeProfileStorage) {
        return null;
    }
    return {
        serverProfileId: activeProfileStorage.serverProfileId,
        profileStorageId: activeProfileStorage.profileStorageId,
        hasStorageKey: typeof activeProfileStorage.storageKey === 'string' && activeProfileStorage.storageKey.length > 0
    };
}

function createMemorySnapshot() {
    let activeRecoveryKeyHandleCount = 0;
    let pendingRecoveryKeyHandleCount = 0;
    for (const key of recoveryKeyHandles.values()) {
        if (key.status === 'active') {
            activeRecoveryKeyHandleCount += 1;
        } else if (key.status === 'pending') {
            pendingRecoveryKeyHandleCount += 1;
        }
    }
    return {
        activeProfileStorage: profileStorageSnapshot(),
        recoveryKeyHandleCount: recoveryKeyHandles.size,
        activeRecoveryKeyHandleCount,
        pendingRecoveryKeyHandleCount,
        recoveryKeyRegistryVersion
    };
}

function snapshotsEqual(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

function createOperationDiagnostics(message, workerReceivedAt, workerQueueDepthAtReceive) {
    return {
        requestId: isPlainObject(message) && typeof message.requestId === 'string' ? message.requestId : '',
        method: isPlainObject(message) && typeof message.method === 'string' ? message.method : 'invalid_request',
        clientDiagnostics: isPlainObject(message?.clientDiagnostics) ? message.clientDiagnostics : null,
        workerReceivedAt,
        workerDequeuedAt: null,
        executeStartedAt: null,
        executeEndedAt: null,
        workerQueueDepthAtReceive,
        storage: {
            reads: 0,
            writes: 0,
            profileReads: 0,
            profileWrites: 0,
            encryptedRecordReads: 0,
            encryptedRecordWrites: 0,
            encryptedCacheReads: 0,
            encryptedCacheWrites: 0,
            recordPutBytes: 0,
            maxRecordPutBytes: 0,
            deferredAccesses: 0
        },
        memoryBefore: null,
        memoryAfter: null,
        errorCode: null
    };
}

const DIAGNOSTIC_STORAGE_KIND_COUNTERS = Object.freeze({
    'profile-read': Object.freeze({ aggregateCounter: 'reads', detailCounter: 'profileReads' }),
    'profile-write': Object.freeze({ aggregateCounter: 'writes', detailCounter: 'profileWrites' }),
    'encrypted-record-read': Object.freeze({ aggregateCounter: 'reads', detailCounter: 'encryptedRecordReads' }),
    'encrypted-record-read-all': Object.freeze({ aggregateCounter: 'reads', detailCounter: 'encryptedRecordReads' }),
    'encrypted-record-write': Object.freeze({ aggregateCounter: 'writes', detailCounter: 'encryptedRecordWrites' }),
    'encrypted-record-storage-changes': Object.freeze({ aggregateCounter: 'writes', detailCounter: 'encryptedRecordWrites' }),
    'encrypted-conversation-cache-read': Object.freeze({ aggregateCounter: 'reads', detailCounter: 'encryptedCacheReads' }),
    'encrypted-conversation-cache-write': Object.freeze({ aggregateCounter: 'writes', detailCounter: 'encryptedCacheWrites' })
});

function recordStorageAccess(kind, count = 1) {
    if (!Object.prototype.hasOwnProperty.call(DIAGNOSTIC_STORAGE_KIND_COUNTERS, kind)) {
        throw { code: 'invalid_diagnostic_storage_kind', message: 'E2EE worker storage diagnostic kind is invalid' };
    }
    const counters = DIAGNOSTIC_STORAGE_KIND_COUNTERS[kind];
    const normalizedCount = Number.isSafeInteger(count) && count > 0 ? count : 1;
    const diagnostics = activeOperationDiagnostics;
    if (!diagnostics) {
        deferredStorageAccessCount += normalizedCount;
        return;
    }
    diagnostics.storage[counters.aggregateCounter] += normalizedCount;
    diagnostics.storage[counters.detailCounter] += normalizedCount;
}

function recordStoragePutBytes(recordBytes) {
    const diagnostics = activeOperationDiagnostics;
    if (!diagnostics || !Number.isSafeInteger(recordBytes) || recordBytes <= 0) {
        return;
    }
    diagnostics.storage.recordPutBytes += recordBytes;
    if (recordBytes > diagnostics.storage.maxRecordPutBytes) {
        diagnostics.storage.maxRecordPutBytes = recordBytes;
    }
}

function finalizeOperationDiagnostics(diagnostics) {
    const memoryBefore = diagnostics.memoryBefore;
    const memoryAfter = diagnostics.memoryAfter || createMemorySnapshot();
    const activeProfileChanged = !snapshotsEqual(
        memoryBefore?.activeProfileStorage || null,
        memoryAfter?.activeProfileStorage || null
    );
    const recoveryKeyRegistryChanged =
        Number(memoryBefore?.recoveryKeyRegistryVersion ?? 0) !== Number(memoryAfter?.recoveryKeyRegistryVersion ?? 0);
    const deferredAccesses = deferredStorageAccessCount;
    deferredStorageAccessCount = 0;
    return {
        requestId: diagnostics.requestId,
        method: diagnostics.method,
        clientDiagnostics: diagnostics.clientDiagnostics,
        workerReceivedAt: roundMs(diagnostics.workerReceivedAt),
        workerDequeuedAt: roundMs(diagnostics.workerDequeuedAt),
        executeStartedAt: roundMs(diagnostics.executeStartedAt),
        executeEndedAt: roundMs(diagnostics.executeEndedAt),
        workerQueueDepthAtReceive: diagnostics.workerQueueDepthAtReceive,
        workerQueueWaitMs: roundMs(diagnostics.workerDequeuedAt - diagnostics.workerReceivedAt),
        workerExecuteMs: roundMs(diagnostics.executeEndedAt - diagnostics.executeStartedAt),
        storage: {
            ...diagnostics.storage,
            deferredAccesses
        },
        memory: {
            activeProfileChanged,
            recoveryKeyRegistryChanged,
            activeRecoveryKeyHandleCount: Number(memoryAfter?.activeRecoveryKeyHandleCount ?? 0),
            pendingRecoveryKeyHandleCount: Number(memoryAfter?.pendingRecoveryKeyHandleCount ?? 0),
            mutationDetected: activeProfileChanged || recoveryKeyRegistryChanged
        },
        errorCode: diagnostics.errorCode
    };
}

function createPendingRecoveryKeyHandle({ serverProfileId, userId, opaqueExportKey }) {
    const scope = activeProfilePayload();
    if (scope.serverProfileId !== serverProfileId) {
        throw { code: 'invalid_request', message: 'recovery key serverProfileId does not match active profile' };
    }
    const handle = `${RECOVERY_KEY_HANDLE_PREFIX}:${serverProfileId}:${userId}:${crypto.randomUUID()}`;
    recoveryKeyHandles.set(handle, {
        keyId: crypto.randomUUID(),
        status: 'pending',
        recordId: null,
        serverProfileId,
        userId,
        profileStorageId: scope.profileStorageId,
        opaqueExportKey: requireBase64Url(opaqueExportKey, 'opaqueExportKey')
    });
    recoveryKeyRegistryVersion += 1;
    return handle;
}

function requireRecoveryKeyHandle(payload) {
    const recoveryKeyHandle = requireString(payload.recoveryKeyHandle, 'recoveryKeyHandle');
    const key = recoveryKeyHandles.get(recoveryKeyHandle);
    if (!key) {
        throw { code: 'missing_recovery_key_handle', message: 'worker recovery key handle is not available' };
    }
    if (key.status !== 'active') {
        throw { code: 'recovery_key_not_active', message: 'worker recovery key handle is not active' };
    }
    const scope = activeProfilePayload();
    if (key.serverProfileId !== scope.serverProfileId || key.profileStorageId !== scope.profileStorageId) {
        throw { code: 'invalid_request', message: 'recovery key handle profile does not match active profile' };
    }
    if (key.serverProfileId !== requireString(payload.serverProfileId, 'serverProfileId')) {
        throw { code: 'invalid_request', message: 'recovery key handle serverProfileId does not match' };
    }
    if (key.userId !== requireString(payload.userId, 'userId')) {
        throw { code: 'invalid_request', message: 'recovery key handle userId does not match' };
    }
    if (key.recordId !== requireString(payload.recordId, 'recordId')) {
        throw { code: 'recovery_record_mismatch', message: 'recovery key handle recordId does not match' };
    }
    return key;
}

function sanitizeError(error) {
    if (error && typeof error === 'object') {
        const code = typeof error.code === 'string' && error.code.length > 0
            ? error.code
            : 'e2ee_worker_error';
        const message = typeof error.message === 'string' && error.message.length > 0
            ? error.message
            : String(error);
        return { code, message };
    }

    return {
        code: 'e2ee_worker_error',
        message: String(error)
    };
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function requireExactObject(value, fields, fieldName) {
    if (!isPlainObject(value)) {
        throw { code: 'invalid_request', message: `${fieldName} must be an object` };
    }
    const actual = Object.keys(value).sort();
    const expected = [...fields].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw { code: 'invalid_request', message: `${fieldName} shape is invalid` };
    }
    return value;
}

function assertExactEnvelope(message) {
    if (!isPlainObject(message)) {
        throw { code: 'invalid_request', message: 'worker request must be an object' };
    }

    const keys = Object.keys(message).sort();
    const expected = ['clientDiagnostics', 'method', 'payload', 'requestId'];
    if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
        throw { code: 'invalid_request', message: 'worker request envelope shape is invalid' };
    }

    if (typeof message.requestId !== 'string' || message.requestId.length === 0) {
        throw { code: 'invalid_request', message: 'requestId is required' };
    }
    if (typeof message.method !== 'string' || !Object.prototype.hasOwnProperty.call(METHOD_TABLE, message.method)) {
        throw { code: 'invalid_request', message: 'method is not supported' };
    }
    if (!isPlainObject(message.payload)) {
        throw { code: 'invalid_request', message: 'payload must be an object' };
    }
    if (!isPlainObject(message.clientDiagnostics)) {
        throw { code: 'invalid_request', message: 'clientDiagnostics must be an object' };
    }
}

async function ensureWasmReady() {
    if (!wasmReady) {
        wasmReady = initWasm({
            module_or_path: new URL('./wasm/speakeasy_e2ee_mls_bg.wasm', import.meta.url)
        });
    }
    await wasmReady;
}

async function ensureDbReady() {
    if (!dbReady) {
        dbReady = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                for (const name of [ENCRYPTED_RECORD_STORE_NAME, ENCRYPTED_CONVERSATION_CACHE_STORE_NAME, SET_ASIDE_RECORD_STORE_NAME, ENCRYPTED_RECOVERY_RECORD_STORE_NAME]) {
                    if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'recordStorageId' });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject({
                code: 'storage_unavailable',
                message: 'E2EE profile storage is unavailable'
            });
            request.onblocked = () => reject({
                code: 'storage_blocked',
                message: 'E2EE profile storage is blocked'
            });
        });
    }
    return dbReady;
}

function activeProfilePayload() {
    if (!activeProfileStorage) {
        throw { code: 'runtime_not_initialized', message: 'profile storage is not initialized' };
    }
    return activeProfileStorage;
}

function encryptedRecordStorageId({ profileStorageId, recordKey }) {
    return `${profileStorageId}:${recordKey}`;
}

function encryptedRecordAad({ serverProfileId, profileStorageId, recordKey }) {
    return new TextEncoder().encode(encryptedRecordStorageId({ serverProfileId, profileStorageId, recordKey }));
}

function encryptedConversationCacheStorageId({ profileStorageId, recordKey }) {
    return `${profileStorageId}:conversation-cache:${recordKey}`;
}

function encryptedConversationCacheAad({ serverProfileId, profileStorageId, recordKey }) {
    return new TextEncoder().encode(encryptedConversationCacheStorageId({ serverProfileId, profileStorageId, recordKey }));
}

function isNativeMlsProfileRecordKey(recordKey) {
    return typeof recordKey === 'string'
        && NATIVE_MLS_PROFILE_RECORD_KEY_PREFIXES.some((prefix) => recordKey.startsWith(prefix));
}

function assertNativeMlsProfileRecord(recordKey, record, fieldName) {
    if (!isNativeMlsProfileRecordKey(recordKey)) {
        throw { code: 'invalid_request', message: `${fieldName}.recordKey is not a native MLS profile record key` };
    }
    if (!isPlainObject(record)) {
        throw { code: 'invalid_request', message: `${fieldName}.record must be an object` };
    }
    if (record.recordVersion !== KEYED_PROFILE_RECORD_VERSION) {
        throw { code: 'invalid_request', message: `${fieldName}.record.recordVersion is not the native MLS keyed profile record version` };
    }
    if (!NATIVE_MLS_PROFILE_RECORD_KIND_SET.has(record.kind)) {
        throw { code: 'invalid_request', message: `${fieldName}.record.kind is not a supported native MLS profile record kind` };
    }
}

let importedProfileCryptoKey = null;

async function activeProfileCryptoKey() {
    const scope = activeProfilePayload();
    if (typeof scope.storageKey !== 'string' || scope.storageKey.length === 0) {
        throw { code: 'runtime_not_initialized', message: 'profile storage encryption key is not initialized' };
    }
    if (importedProfileCryptoKey?.storageKey === scope.storageKey) {
        return await importedProfileCryptoKey.keyPromise;
    }
    const keyPromise = crypto.subtle.importKey(
        'raw',
        decodeBase64UrlBytes(scope.storageKey, 'profileStorage.storageKey'),
        'AES-GCM',
        false,
        ['encrypt', 'decrypt']
    );
    importedProfileCryptoKey = { storageKey: scope.storageKey, keyPromise };
    try {
        return await keyPromise;
    } catch (error) {
        importedProfileCryptoKey = null;
        throw error;
    }
}

const profileEnvelopeKind = defineRecordKind({ store: ENCRYPTED_RECORD_STORE_NAME, kind: 'profile-envelope', version: 1,
    validate(raw) {
        let value;
        try { value = JSON.parse(raw); }
        catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            throw new ValidationRefusal('record_invalid', 'Profile record JSON is invalid');
        }
        if (!isPlainObject(value) || Object.keys(value).sort().join(',') !== 'record,version'
            || value.version !== ENCRYPTED_RECORD_VERSION || !isPlainObject(value.record)) {
            throw new ValidationRefusal('record_invalid', 'Profile record envelope is invalid');
        }
        return value.record;
    }
});
const nativeProfileKind = defineRecordKind({ store: ENCRYPTED_RECORD_STORE_NAME, kind: 'native-profile', version: 3,
    validate({ recordKey, record }) {
        if (isPlainObject(record) && record.recordVersion === LEGACY_KEYED_PROFILE_RECORD_VERSION) {
            throw { code: 'e2ee_identity_format_reset_required', message: 'local E2EE identity has an unsupported profile record format' };
        }
        if (isPlainObject(record) && (record.recordVersion === MIGRATABLE_KEYED_PROFILE_RECORD_VERSION
            || (record.recordVersion === KEYED_PROFILE_RECORD_VERSION && (record.kind === 'user-trusted-root'
                || record.kind === 'user-trusted-root-history')))) {
            return Object.freeze({ migratable: true, recordKey, record });
        }
        try { assertNativeMlsProfileRecord(recordKey, record, 'encryptedProfileRecord'); }
        catch (error) {
            if (error?.code !== 'invalid_request') throw error;
            throw new ValidationRefusal('record_invalid', 'Native profile record is invalid');
        }
        return record;
    }
});
const cacheEnvelopeKind = defineRecordKind({ store: ENCRYPTED_CONVERSATION_CACHE_STORE_NAME, kind: 'cache-envelope', version: 1,
    validate: profileEnvelopeKind.validate });

function readEnvelope(kind, bytes) {
    const result = readRecord(kind, new TextDecoder().decode(new Uint8Array(bytes)));
    if (result.status === 'refused') throw result.refusal;
    return result.record;
}

async function decryptEncryptedRecordRow(recordKey, row, cryptoKey) {
    const scope = activeProfilePayload();
    const plaintextBytes = await crypto.subtle.decrypt(
        {
            name: 'AES-GCM',
            iv: decodeBase64UrlBytes(row.iv, 'encryptedProfileRecord.iv'),
            additionalData: encryptedRecordAad({ ...scope, recordKey })
        },
        cryptoKey,
        decodeBase64UrlBytes(row.ciphertext, 'encryptedProfileRecord.ciphertext')
    );
    return readEnvelope(profileEnvelopeKind, plaintextBytes);
}

async function decryptEncryptedConversationCacheRow(recordKey, row, cryptoKey) {
    const scope = activeProfilePayload();
    const plaintextBytes = await crypto.subtle.decrypt(
        {
            name: 'AES-GCM',
            iv: decodeBase64UrlBytes(row.iv, 'encryptedConversationCacheRecord.iv'),
            additionalData: encryptedConversationCacheAad({ ...scope, recordKey })
        },
        cryptoKey,
        decodeBase64UrlBytes(row.ciphertext, 'encryptedConversationCacheRecord.ciphertext')
    );
    return readConversationCacheRecord(recordKey, readEnvelope(cacheEnvelopeKind, plaintextBytes));
}

function recoveryRecordId(userId) {
    return `${activeProfilePayload().profileStorageId}:recovery:${userId}`;
}

function recoveryRecordAad(userId) {
    const scope = activeProfilePayload();
    return new TextEncoder().encode(JSON.stringify(['encryptedRecoveryRecords', scope.serverProfileId, scope.profileStorageId, userId]));
}

async function decodeRecoveryRow(row) {
    const key = await activeProfileCryptoKey();
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeBase64UrlBytes(row.iv, 'recovery.iv'),
        additionalData: recoveryRecordAad(row.userId) }, key, decodeBase64UrlBytes(row.ciphertext, 'recovery.ciphertext'));
    const record = validateRecoveryAttempt(JSON.parse(new TextDecoder().decode(bytes)));
    if (record.userId !== row.userId || row.recordStorageId !== recoveryRecordId(record.userId)) {
        throw new ValidationRefusal('record_invalid', 'Recovery record scope mismatch');
    }
    if (record.registration?.request && (record.registration.request.serverProfileId !== activeProfilePayload().serverProfileId
        || record.registration.digest !== await sha256Base64Url(new TextEncoder().encode(JSON.stringify(record.registration.request))))) {
        throw new ValidationRefusal('record_invalid', 'Recovery Finish identity mismatch');
    }
    if (record.pendingUpload !== null && (record.pendingUpload.request.serverProfileId !== activeProfilePayload().serverProfileId
        || record.pendingUpload.digest !== await sha256Base64Url(new TextEncoder().encode(JSON.stringify(record.pendingUpload.request))))) {
        throw new ValidationRefusal('record_invalid', 'Recovery upload identity mismatch');
    }
    return record;
}

async function loadRecoveryAttempt(userId) {
    const database = await ensureDbReady();
    const row = await new Promise((resolve, reject) => {
        const transaction = database.transaction(ENCRYPTED_RECOVERY_RECORD_STORE_NAME, 'readonly');
        const request = transaction.objectStore(ENCRYPTED_RECOVERY_RECORD_STORE_NAME).get(recoveryRecordId(userId));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    if (row === undefined) {
        const archived = await readSetAsideProfileRecords(ENCRYPTED_RECOVERY_RECORD_STORE_NAME);
        return archived.records.some(saved => saved.recordKey === userId)
            ? recoveryCustodyUnavailable(archived.count) : createRecoveryAttempt(userId);
    }
    try {
        return await decodeRecoveryRow(row);
    } catch (error) {
        if (!(error instanceof ValidationRefusal) && !(error instanceof SyntaxError) && error?.name !== 'OperationError') throw error;
        const changed = await setAsideProfileRows([{ row, refusal: error instanceof ValidationRefusal ? error
            : new ValidationRefusal('record_invalid', 'Recovery custody could not be opened') }], ENCRYPTED_RECOVERY_RECORD_STORE_NAME);
        if (changed) return await loadRecoveryAttempt(userId);
        const archived = await readSetAsideProfileRecords(ENCRYPTED_RECOVERY_RECORD_STORE_NAME);
        return recoveryCustodyUnavailable(archived.count);
    }
}

function recoveryCustodyUnavailable(setAsideCount) {
    return { status: 'custody-unavailable', code: 'recovery_custody_unavailable', setAsideCount,
        message: 'Your saved recovery keys could not be opened. Your server backup is unchanged. Keep this profile and use another trusted device to recover access before setting up a new backup.' };
}

async function storeRecoveryAttempt(record) {
    validateRecoveryAttempt(record);
    const key = await activeProfileCryptoKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: recoveryRecordAad(record.userId) },
        key, new TextEncoder().encode(JSON.stringify(record)));
    const database = await ensureDbReady();
    await new Promise((resolve, reject) => {
        const transaction = database.transaction(ENCRYPTED_RECOVERY_RECORD_STORE_NAME, 'readwrite', { durability: 'strict' });
        transaction.objectStore(ENCRYPTED_RECOVERY_RECORD_STORE_NAME).put({ recordStorageId: recoveryRecordId(record.userId),
            userId: record.userId, iv: encodeBase64UrlBytes(iv), ciphertext: encodeBase64UrlBytes(new Uint8Array(ciphertext)) });
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
    });
}

function cacheRecoveryAttemptKeys(record) {
    if (record.status === 'custody-unavailable') return new Map();
    const handles = new Map();
    const scope = activeProfilePayload();
    for (const key of record.keys) {
        let handle = [...recoveryKeyHandles].find(([, cached]) => cached.keyId === key.keyId
            && cached.profileStorageId === scope.profileStorageId)?.[0];
        if (!handle) {
            handle = `${RECOVERY_KEY_HANDLE_PREFIX}:${crypto.randomUUID()}`;
            recoveryKeyHandles.set(handle, { ...key, serverProfileId: scope.serverProfileId, userId: record.userId,
                profileStorageId: scope.profileStorageId, status: key.recordId === null ? 'pending' : 'active' });
            recoveryKeyRegistryVersion += 1;
        }
        const cached = recoveryKeyHandles.get(handle);
        cached.recordId = key.recordId;
        cached.status = key.recordId === null ? 'pending' : 'active';
        handles.set(key.keyId, handle);
    }
    return handles;
}

async function reopenRecoveryCustody() {
    recoveryKeyHandles.clear();
    const database = await ensureDbReady();
    const rows = await new Promise((resolve, reject) => {
        const request = database.transaction(ENCRYPTED_RECOVERY_RECORD_STORE_NAME, 'readonly')
            .objectStore(ENCRYPTED_RECOVERY_RECORD_STORE_NAME).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    const prefix = `${activeProfilePayload().profileStorageId}:recovery:`;
    for (const row of rows) {
        if (row.recordStorageId.startsWith(prefix)) cacheRecoveryAttemptKeys(await loadRecoveryAttempt(row.userId));
    }
}

async function readRecoveryAttempt(payload) {
    requireExactRecoveryObject(payload, ['userId'], 'readRecoveryAttempt');
    const record = await loadRecoveryAttempt(requireString(payload.userId, 'userId'));
    if (record.status === 'custody-unavailable') return record;
    return projectRecoveryAttempt(record, cacheRecoveryAttemptKeys(record));
}

async function transitionRecoveryAttempt(payload) {
    requireExactRecoveryObject(payload, ['userId', 'transition', 'value'], 'transitionRecoveryAttempt');
    const record = await loadRecoveryAttempt(requireString(payload.userId, 'userId'));
    if (record.status === 'custody-unavailable') throw record;
    const { transition, value } = payload;
    if (transition === 'start') {
        if (record.pendingUpload !== null || (record.registration !== null
            && ['pending-finish', 'unknown', 'custody', 'uploading'].includes(record.state))) {
            throw { code: 'recovery_attempt_pending', message: 'Finish the existing recovery attempt first' };
        }
        if (record.registration !== null) record.registrationHistory.push(record.registration);
        record.registration = { start: value, request: null, digest: null, keyId: null, record: null };
        record.state = 'key-shown';
    } else if (transition === 'pending-finish') {
        if (!record.registration || record.registration.request !== null) throw new Error('Recovery Finish already prepared');
        const key = recoveryKeyHandles.get(value.pendingRecoveryKeyHandle);
        if (!key || key.userId !== record.userId || key.profileStorageId !== activeProfilePayload().profileStorageId) throw new Error('Recovery pending key missing');
        record.keys.push({ keyId: key.keyId, recordId: null, opaqueExportKey: key.opaqueExportKey });
        record.registration.request = value.request;
        record.registration.keyId = key.keyId;
        record.registration.digest = await sha256Base64Url(new TextEncoder().encode(JSON.stringify(value.request)));
        record.state = 'pending-finish';
    } else if (transition === 'registration-refused') {
        if (!record.registration?.request || record.registration.record !== null) throw new Error('Recovery registration is not pending');
        record.state = 'key-shown';
    } else if (transition === 'unknown') {
        if (!record.registration?.request) throw new Error('Recovery Finish is not prepared');
        record.state = 'unknown';
    } else if (transition === 'custody') {
        if (!record.registration?.request) throw new Error('Recovery Finish is not prepared');
        if (value.opaqueCredentialIdentifier !== record.registration.start.opaqueCredentialIdentifier || value.recordId === undefined) throw new Error('Recovery receipt is invalid');
        const key = record.keys.find(key => key.keyId === record.registration.keyId);
        key.recordId = value.recordId;
        record.registration.record = value;
        record.state = 'custody';
        record.revision += 1;
    } else if (transition === 'dirty') {
        record.revision += 1;
    } else if (transition === 'uploading') {
        if (record.pendingUpload !== null) throw new Error('Recovery upload is already prepared');
        record.pendingUpload = { request: value.request, revision: value.revision,
            digest: await sha256Base64Url(new TextEncoder().encode(JSON.stringify(value.request))) };
        record.state = 'uploading';
    } else if (transition === 'usable') {
        const upload = record.pendingUpload;
        if (!upload || value.recordId !== upload.request.recordId || value.recoveryGeneration !== upload.request.recoveryGeneration
            || value.ciphertextSha256 !== upload.request.ciphertextSha256 || value.backupNonce !== upload.request.backupNonce
            || value.aadSha256 !== upload.request.aadSha256 || value.serverProfileId !== upload.request.serverProfileId
            || value.recoveryMode !== upload.request.recoveryMode || value.signedByDeviceId !== upload.request.signedByDeviceId
            || value.backupSignature !== upload.request.backupSignature) throw new Error('Recovery upload acknowledgement mismatch');
        record.ackedRevision = Math.max(record.ackedRevision, upload.revision);
        record.pendingUpload = null;
        record.state = 'usable';
    } else if (transition === 'upload-refused') {
        const upload = record.pendingUpload;
        if (!upload || value.recordId !== upload.request.recordId
            || value.recoveryGeneration !== upload.request.recoveryGeneration) throw new Error('Recovery upload refusal mismatch');
        record.pendingUpload = null;
        record.revision += 1;
        record.state = 'usable';
    } else if (transition === 'restore') {
        record.restore = value;
    } else if (transition === 'dispose-custody') {
        const profileStorageId = activeProfilePayload().profileStorageId;
        for (const [handle, cached] of recoveryKeyHandles) {
            if (cached.userId === record.userId && cached.profileStorageId === profileStorageId) recoveryKeyHandles.delete(handle);
        }
        recoveryKeyRegistryVersion += 1;
        record.keys = [];
        record.registration = null;
        record.registrationHistory = [];
        record.pendingUpload = null;
        record.state = 'key-shown';
    } else throw new Error('Unsupported recovery journal transition');
    await storeRecoveryAttempt(record);
    return projectRecoveryAttempt(record, cacheRecoveryAttemptKeys(record));
}

async function encryptRecordEnvelope(recordKey, record, cryptoKey) {
    const scope = activeProfilePayload();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify({
        version: ENCRYPTED_RECORD_VERSION,
        record
    }));
    const ciphertext = await crypto.subtle.encrypt(
        {
            name: 'AES-GCM',
            iv,
            additionalData: encryptedRecordAad({ ...scope, recordKey })
        },
        cryptoKey,
        plaintext
    );
    return {
        recordKey,
        iv: encodeBase64UrlBytes(iv),
        ciphertext: encodeBase64UrlBytes(new Uint8Array(ciphertext))
    };
}

async function encryptConversationCacheEnvelope(recordKey, record, cryptoKey) {
    const scope = activeProfilePayload();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify({
        version: ENCRYPTED_RECORD_VERSION,
        record
    }));
    const ciphertext = await crypto.subtle.encrypt(
        {
            name: 'AES-GCM',
            iv,
            additionalData: encryptedConversationCacheAad({ ...scope, recordKey })
        },
        cryptoKey,
        plaintext
    );
    return {
        recordKey,
        iv: encodeBase64UrlBytes(iv),
        ciphertext: encodeBase64UrlBytes(new Uint8Array(ciphertext))
    };
}

function requireRecordKeys(value, fieldName) {
    if (!Array.isArray(value) || value.length === 0) {
        throw { code: 'invalid_request', message: `${fieldName} must be a non-empty array` };
    }
    return value.map((recordKey, index) => requireString(recordKey, `${fieldName}[${index}]`));
}

async function readEncryptedRecordRows(recordKeys) {
    const scope = activeProfilePayload();
    const db = await ensureDbReady();
    recordStorageAccess('encrypted-record-read', recordKeys.length);
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_RECORD_STORE_NAME, 'readonly');
        const store = transaction.objectStore(ENCRYPTED_RECORD_STORE_NAME);
        const rows = new Array(recordKeys.length).fill(null);
        recordKeys.forEach((recordKey, index) => {
            const request = store.get(encryptedRecordStorageId({ ...scope, recordKey }));
            request.onsuccess = () => {
                rows[index] = request.result || null;
            };
        });
        transaction.oncomplete = () => resolve(rows);
        transaction.onerror = () => reject({
            code: 'storage_read_failed',
            message: 'E2EE encrypted profile record read failed'
        });
        transaction.onabort = () => reject({
            code: 'storage_read_failed',
            message: 'E2EE encrypted profile record read failed'
        });
    });
}

async function readEncryptedConversationCacheRows(recordKeys) {
    const scope = activeProfilePayload();
    const db = await ensureDbReady();
    recordStorageAccess('encrypted-conversation-cache-read', recordKeys.length);
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME, 'readonly');
        const store = transaction.objectStore(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME);
        const rows = new Array(recordKeys.length).fill(null);
        recordKeys.forEach((recordKey, index) => {
            const request = store.get(encryptedConversationCacheStorageId({ ...scope, recordKey }));
            request.onsuccess = () => {
                rows[index] = request.result || null;
            };
        });
        transaction.oncomplete = () => resolve(rows);
        transaction.onerror = () => reject({
            code: 'storage_read_failed',
            message: 'E2EE encrypted conversation cache record read failed'
        });
        transaction.onabort = () => reject({
            code: 'storage_read_failed',
            message: 'E2EE encrypted conversation cache record read failed'
        });
    });
}

async function readSetAsideProfileRecords(sourceStore = ENCRYPTED_RECORD_STORE_NAME) {
    const db = await ensureDbReady();
    const scope = activeProfilePayload();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SET_ASIDE_RECORD_STORE_NAME, 'readonly');
        const request = tx.objectStore(SET_ASIDE_RECORD_STORE_NAME).getAll();
        tx.oncomplete = () => resolve({
            records: request.result.filter(row => row.namespace === scope.profileStorageId && row.sourceStore === sourceStore),
            count: request.result.length
        });
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

async function setAsideProfileRows(failures, sourceStore = ENCRYPTED_RECORD_STORE_NAME) {
    if (failures.length === 0) return false;
    const scope = activeProfilePayload();
    const entries = await Promise.all(failures.map(async ({ row, refusal }) => {
        if (!(refusal instanceof ValidationRefusal)) throw new TypeError('Only a validation refusal may set an encrypted record aside');
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(row)));
        const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        const prefix = sourceStore === ENCRYPTED_RECORD_STORE_NAME
            ? encryptedRecordStorageId({ ...scope, recordKey: '' })
            : sourceStore === ENCRYPTED_RECOVERY_RECORD_STORE_NAME ? `${scope.profileStorageId}:recovery:`
                : encryptedConversationCacheStorageId({ ...scope, recordKey: '' });
        return { recordStorageId: `${row.recordStorageId}:${fingerprint}`, sourceStore,
            recordKey: row.recordStorageId.slice(prefix.length), namespace: scope.profileStorageId, originalRow: row,
            fingerprint,
            reason: refusal.reason, setAsideAt: Date.now() };
    }));
    const db = await ensureDbReady();
    return await new Promise((resolve, reject) => {
        let changed = false;
        let count = 0;
        const tx = db.transaction([sourceStore, SET_ASIDE_RECORD_STORE_NAME], 'readwrite', { durability: 'strict' });
        const source = tx.objectStore(sourceStore);
        const archive = tx.objectStore(SET_ASIDE_RECORD_STORE_NAME);
        const changedEntries = new Set();
        let remaining = entries.length;
        for (const entry of entries) {
            const current = source.get(entry.originalRow.recordStorageId);
            current.onsuccess = () => {
                if (JSON.stringify(current.result) !== JSON.stringify(entry.originalRow)) changedEntries.add(entry);
                remaining -= 1;
                if (remaining !== 0) return;
                changed = changedEntries.size > 0;
                const snapshots = changed ? [...changedEntries] : entries;
                let remainingSnapshots = snapshots.length;
                for (const snapshot of snapshots) {
                    const existing = archive.get(snapshot.recordStorageId);
                    existing.onsuccess = () => {
                        if (existing.result === undefined) archive.add(snapshot);
                        if (!changed) {
                            source.delete(snapshot.originalRow.recordStorageId);
                            if (sourceStore === ENCRYPTED_RECORD_STORE_NAME && (snapshot.recordKey.startsWith('user-trusted-root:')
                                || snapshot.recordKey === 'trusted-root-pin-revision')) {
                                trustedRootPinLedger.invalidate(source, scope.profileStorageId);
                            }
                        }
                        remainingSnapshots -= 1;
                        if (remainingSnapshots === 0) {
                            const counting = archive.getAll();
                            counting.onsuccess = () => { count = counting.result.length; };
                        }
                    };
                }
            };
        }
        tx.oncomplete = () => {
            self.postMessage({ type: 'encrypted-records-set-aside', count });
            resolve(changed);
        };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

async function readAllEncryptedProfileRecordsForActiveProfile(setAsideInvalid = true) {
    const scope = activeProfilePayload();
    const db = await ensureDbReady();
    const rows = await new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_RECORD_STORE_NAME, 'readonly');
        const store = transaction.objectStore(ENCRYPTED_RECORD_STORE_NAME);
        const request = store.getAll();
        transaction.oncomplete = () => resolve(request.result);
        request.onerror = () => reject({
            code: 'storage_read_failed',
            message: 'E2EE encrypted profile records read failed'
        });
        transaction.onerror = () => reject({
            code: 'storage_read_failed',
            message: 'E2EE encrypted profile records read failed'
        });
        transaction.onabort = () => reject({
            code: 'storage_read_failed',
            message: 'E2EE encrypted profile records read failed'
        });
    });
    const prefix = encryptedRecordStorageId({ ...scope, recordKey: '' });
    const revisionStorageId = trustedRootPinLedger.revisionStorageId(scope.profileStorageId);
    const unidentifiedRecordCount = rows.filter(row => {
        if (!row || typeof row.recordStorageId !== 'string') return true;
        if (row.recordStorageId === revisionStorageId) return false;
        return row.recordStorageId.startsWith(prefix) && !isNativeMlsProfileRecordKey(row.recordStorageId.slice(prefix.length));
    }).length;
    const profileRows = rows
        .filter((row) => row && typeof row.recordStorageId === 'string' && row.recordStorageId.startsWith(prefix))
        .filter((row) => isNativeMlsProfileRecordKey(row.recordStorageId.slice(prefix.length)))
        .sort((left, right) => String(left.recordKey).localeCompare(String(right.recordKey)));
    recordStorageAccess('encrypted-record-read-all', profileRows.length);
    const cryptoKey = await activeProfileCryptoKey();
    const records = [];
    const migratableRecords = [];
    const failures = [];
    let decryptedCount = 0;
    for (const row of profileRows) {
        const recordKey = row.recordStorageId.slice(prefix.length);
        let record;
        try {
            record = await decryptEncryptedRecordRow(recordKey, row, cryptoKey);
        } catch (error) {
            if (error?.name !== 'OperationError' && error?.code !== 'profile_record_invalid' && error?.code !== 'invalid_request') throw error;
            if (error?.code === 'profile_record_invalid') decryptedCount += 1;
            const refusal = error instanceof ValidationRefusal ? error : new ValidationRefusal('decrypt_failed', 'Encrypted row could not be decrypted');
            failures.push({ row, refusal });
            continue;
        }
        decryptedCount += 1;
        try {
            if (row.recordKey !== recordKey) throw new ValidationRefusal('record_invalid', 'Encrypted profile record identity does not match its storage key');
            const validation = readRecord(nativeProfileKind, { recordKey, record });
            if (validation.status === 'refused') throw validation.refusal;
            if (validation.record.migratable === true) migratableRecords.push({ recordKey, record });
            else records.push({ recordKey, record });
        } catch (error) {
            if (!(error instanceof ValidationRefusal)) throw error;
            failures.push({ row, refusal: error });
            continue;
        }
    }
    if (profileRows.length > 0 && decryptedCount === 0) {
        throw { code: 'profile_storage_unavailable', message: 'Encrypted data could not be read. The originals are kept on this device.' };
    }
    const revisionRow = rows.find(row => row.recordStorageId === revisionStorageId);
    let revisionRefused = false;
    try {
        trustedRootPinLedger.restoreRevision(revisionRow);
    } catch (error) {
        if (error?.code !== 'profile_record_invalid') throw error;
        failures.push({ row: revisionRow, refusal: new ValidationRefusal('record_invalid', error.message) });
        revisionRefused = true;
    }
    if (setAsideInvalid && (await setAsideProfileRows(failures) || revisionRefused)) return readAllEncryptedProfileRecordsForActiveProfile();
    const setAside = await readSetAsideProfileRecords();
    trustedRootPinLedger.recordRows(profileRows.filter(row => !failures.some(item => item.row === row)));
    return { records, migratableRecords, sourceRows: profileRows, unidentifiedRecordCount, unavailableRecordKeys: [...new Set(setAside.records.map(row => row.recordKey).concat(failures.map(({ row }) => row.recordStorageId.slice(prefix.length))))].filter(key => !records.some(record => record.recordKey === key)), setAsideCount: setAside.count };

}

async function listRoomEncryptionEvidence(payload) {
    requireExactObject(payload, [], 'listRoomEncryptionEvidence payload');
    const { records, unavailableRecordKeys, migratableRecords, unidentifiedRecordCount } = await readAllEncryptedProfileRecordsForActiveProfile(false);
    const rooms = new Map();
    for (const { record } of records) {
        let group;
        if (record.kind === 'device-room-conversation-group') group = record.group;
        else if (record.kind === 'device-detached-room-conversation-group') group = record.detachedState.group;
        else if (record.kind === 'pending-room-conversation-mls') group = record.pendingState;
        else continue;
        const roomType = group.groupContext.conversationType === 'voice' ? 'voice' : 'text';
        rooms.set(group.roomId, { roomId: group.roomId, roomType,
            encryptionMode: roomType === 'voice' ? 'media_mls_v1' : 'mls_v2' });
    }
    for (const key of unavailableRecordKeys) {
        const roomId = /^device:[^:]+:room-conversation-group:([^:]+):/.exec(key)?.[1];
        if (roomId && !rooms.has(roomId)) rooms.set(roomId, { roomId, roomType: 'text', encryptionMode: 'mls_v2' });
    }
    return { rooms: [...rooms.values()], unavailableRecordCount: unavailableRecordKeys.length + migratableRecords.length + unidentifiedRecordCount };
}

async function readEncryptedProfileRecords(payload) {
    requireExactObject(payload, ['recordKeys'], 'readEncryptedProfileRecords payload');
    const recordKeys = requireRecordKeys(payload.recordKeys, 'recordKeys');
    for (const [index, recordKey] of recordKeys.entries()) {
        if (!isNativeMlsProfileRecordKey(recordKey)) {
            throw { code: 'invalid_request', message: `recordKeys[${index}] is not a native MLS profile record key` };
        }
    }
    const rows = await readEncryptedRecordRows(recordKeys);
    const setAside = await readSetAsideProfileRecords();
    const cryptoKey = await activeProfileCryptoKey();
    const records = [];
    for (let index = 0; index < recordKeys.length; index += 1) {
        const recordKey = recordKeys[index];
        const row = rows[index];
        if (!row && setAside.records.some(saved => saved.recordKey === recordKey)) {
            throw { code: 'profile_record_unavailable', message: 'Stored encryption data is set aside and has been kept.' };
        }
        let record = null;
        if (row) {
            try {
                record = await decryptEncryptedRecordRow(recordKey, row, cryptoKey);
                const validation = readRecord(nativeProfileKind, { recordKey, record });
                if (validation.status === 'refused') throw validation.refusal;
                if (validation.record.migratable === true) throw { code: 'profile_record_unavailable', message: 'Stored encryption data requires profile initialization.' };
            } catch (error) {
                if (!(error instanceof ValidationRefusal) && error?.name !== 'OperationError' && error?.code !== 'invalid_request') throw error;
                const refusal = error instanceof ValidationRefusal ? error : new ValidationRefusal('decrypt_failed', 'Stored encryption data could not be decrypted');
                const changed = await setAsideProfileRows([{ row, refusal }]);
                if (changed) return await readEncryptedProfileRecords(payload);
                throw { code: 'profile_record_unavailable', message: 'Stored encryption data is set aside and has been kept.' };
            }
        }
        records.push({
            recordKey,
            record
        });
    }
    return { records };
}

function normalizeStorageChanges(storageChanges) {
    requireExactObject(storageChanges, ['deletes', 'puts'], 'storageChanges');
    if (!Array.isArray(storageChanges.puts)) {
        throw { code: 'invalid_request', message: 'storageChanges.puts must be an array' };
    }
    if (!Array.isArray(storageChanges.deletes)) {
        throw { code: 'invalid_request', message: 'storageChanges.deletes must be an array' };
    }
    const puts = storageChanges.puts.map((item, index) => {
        requireExactObject(item, ['record', 'recordKey'], `storageChanges.puts[${index}]`);
        const recordKey = requireString(item.recordKey, `storageChanges.puts[${index}].recordKey`);
        assertNativeMlsProfileRecord(recordKey, item.record, `storageChanges.puts[${index}]`);
        return { recordKey, record: item.record };
    });
    const deletes = storageChanges.deletes.map((recordKey, index) => requireString(recordKey, `storageChanges.deletes[${index}]`));
    deletes.forEach((recordKey, index) => {
        if (!isNativeMlsProfileRecordKey(recordKey)) {
            throw { code: 'invalid_request', message: `storageChanges.deletes[${index}] is not a native MLS profile record key` };
        }
    });
    return { puts, deletes };
}

function composeProfileStorageChanges(changeSets) {
    const changes = new Map();
    for (const changeSet of changeSets) {
        const normalized = normalizeStorageChanges(changeSet);
        for (const put of normalized.puts) {
            changes.set(put.recordKey, put);
        }
        for (const recordKey of normalized.deletes) {
            changes.set(recordKey, null);
        }
    }
    const puts = [];
    const deletes = [];
    for (const [recordKey, put] of changes) {
        if (put === null) {
            deletes.push(recordKey);
        } else {
            puts.push(put);
        }
    }
    return { puts, deletes };
}

function assertLoadedPinRowsUnchanged(store, rows, ledger, onConflict, deletes = []) {
    const scope = activeProfilePayload();
    const committed = ledger.fence(store, scope.profileStorageId, [...rows.map(row => row.recordKey), ...deletes], onConflict);
    const guarded = [...rows, ...deletes.map(recordKey => ({ recordKey,
        recordStorageId: encryptedRecordStorageId({ ...scope, recordKey }) }))];
    assertPinRowsUnchanged(store, guarded, ledger, onConflict);
    return committed;
}

async function adoptRootEquivalentPinRows(puts, cryptoKey) {
    const pinPuts = new Map(puts.filter((put) => put.recordKey.startsWith('user-trusted-root:'))
        .map((put) => [put.recordKey, put.record]));
    const keys = [...new Set([...trustedRootPinLedger.recordKeys(), ...pinPuts.keys()])];
    const scope = activeProfilePayload();
    const db = await ensureDbReady();
    const snapshot = await new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_RECORD_STORE_NAME, 'readonly');
        const request = transaction.objectStore(ENCRYPTED_RECORD_STORE_NAME).getAll();
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
    const prefix = encryptedRecordStorageId({ ...scope, recordKey: 'user-trusted-root:' });
    const pinRows = new Map(snapshot.filter(row => typeof row?.recordStorageId === 'string' && row.recordStorageId.startsWith(prefix))
        .map(row => [row.recordStorageId, row]));
    const storedRows = keys.map(recordKey => pinRows.get(encryptedRecordStorageId({ ...scope, recordKey })) ?? null);
    const adopted = [];
    for (const [index, recordKey] of keys.entries()) {
        const stored = storedRows[index];
        if ((stored?.ciphertext ?? null) === trustedRootPinLedger.ciphertext(recordKey)) continue;
        if (stored === null) return false;
        const expected = [];
        const prior = trustedRootPinLedger.row(recordKey);
        if (prior) expected.push(await decryptEncryptedRecordRow(recordKey, prior, cryptoKey));
        if (pinPuts.has(recordKey)) expected.push(pinPuts.get(recordKey));
        const storedRecord = await decryptEncryptedRecordRow(recordKey, stored, cryptoKey);
        if (!expected.some((record) => storedRecord.userId === record.userId
            && storedRecord.rootPublicKey === record.rootPublicKey
            && storedRecord.rootGeneration === record.rootGeneration
            && JSON.stringify(storedRecord.supersededRoots) === JSON.stringify(record.supersededRoots))) return false;
        adopted.push({ ...stored, recordKey });
    }
    const revisionChanged = trustedRootPinLedger.restoreRevision(snapshot.find(row => row.recordStorageId === trustedRootPinLedger.revisionStorageId(scope.profileStorageId)));
    trustedRootPinLedger.recordRows(adopted);
    return adopted.length > 0 || revisionChanged;
}

async function commitAdoptingRootEquivalentPins(commit, puts, cryptoKey) {
    try {
        await commit();
    } catch (error) {
        if (error?.code !== 'trusted_root_pin_conflict' || !(await adoptRootEquivalentPinRows(puts, cryptoKey))) throw error;
        await commit();
    }
}

async function applyEncryptedProfileStorageChanges(storageChanges) {
    const scope = activeProfilePayload();
    scope.pendingStorageChanges.push(storageChanges);
    const normalized = composeProfileStorageChanges(scope.pendingStorageChanges);
    if (normalized.puts.length === 0 && normalized.deletes.length === 0) {
        scope.pendingStorageChanges = [];
        return { putCount: 0, deleteCount: 0 };
    }
    const cryptoKey = await activeProfileCryptoKey();
    const encryptedRows = [];
    for (const put of normalized.puts) {
        recordStoragePutBytes(JSON.stringify(put.record).length);
        encryptedRows.push(await encryptRecordEnvelope(put.recordKey, put.record, cryptoKey));
    }
    const db = await ensureDbReady();
    const commit = () => new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_RECORD_STORE_NAME, 'readwrite', { durability: 'strict' });
        let pinConflict = null;
        transaction.oncomplete = () => {
            commitTrustRevision();
            trustedRootPinLedger.recordRows(encryptedRows);
            resolve();
        };
        transaction.onerror = () => reject(pinConflict ?? {
            code: 'storage_write_failed',
            message: 'E2EE encrypted profile storage changes write failed'
        });
        transaction.onabort = () => reject(pinConflict ?? {
            code: 'storage_write_failed',
            message: 'E2EE encrypted profile storage changes write failed'
        });
        const store = transaction.objectStore(ENCRYPTED_RECORD_STORE_NAME);
        const commitTrustRevision = assertLoadedPinRowsUnchanged(store, encryptedRows.map((row) => ({
            ...row,
            recordStorageId: encryptedRecordStorageId({ ...scope, recordKey: row.recordKey })
        })), trustedRootPinLedger, (error) => { pinConflict = error; }, normalized.deletes);
        const updatedAt = new Date().toISOString();
        recordStorageAccess('encrypted-record-storage-changes', normalized.puts.length + normalized.deletes.length);
        for (const encryptedRow of encryptedRows) {
            store.put({
                recordStorageId: encryptedRecordStorageId({ ...scope, recordKey: encryptedRow.recordKey }),
                serverProfileId: scope.serverProfileId,
                profileStorageId: scope.profileStorageId,
                recordKey: encryptedRow.recordKey,
                iv: encryptedRow.iv,
                ciphertext: encryptedRow.ciphertext,
                updatedAt
            });
        }
        for (const recordKey of normalized.deletes) {
            store.delete(encryptedRecordStorageId({ ...scope, recordKey }));
        }
    });
    await commitAdoptingRootEquivalentPins(commit, normalized.puts, cryptoKey);
    scope.pendingStorageChanges = [];
    return {
        putCount: normalized.puts.length,
        deleteCount: normalized.deletes.length
    };
}

async function writeEncryptedProfileRecords(payload) {
    requireExactObject(payload, ['records'], 'writeEncryptedProfileRecords payload');
    if (!Array.isArray(payload.records) || payload.records.length === 0) {
        throw { code: 'invalid_request', message: 'records must be a non-empty array' };
    }
    const cryptoKey = await activeProfileCryptoKey();
    const encryptedRows = [];
    for (const [index, item] of payload.records.entries()) {
        requireExactObject(item, ['record', 'recordKey'], `records[${index}]`);
        const recordKey = requireString(item.recordKey, `records[${index}].recordKey`);
        assertNativeMlsProfileRecord(recordKey, item.record, `records[${index}]`);
        encryptedRows.push(await encryptRecordEnvelope(recordKey, item.record, cryptoKey));
    }
    const scope = activeProfilePayload();
    const db = await ensureDbReady();
    const commit = () => new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_RECORD_STORE_NAME, 'readwrite', { durability: 'strict' });
        let pinConflict = null;
        transaction.oncomplete = () => {
            commitTrustRevision();
            trustedRootPinLedger.recordRows(encryptedRows);
            resolve();
        };
        transaction.onerror = () => reject(pinConflict ?? {
            code: 'storage_write_failed',
            message: 'E2EE encrypted profile record write failed'
        });
        transaction.onabort = () => reject(pinConflict ?? {
            code: 'storage_write_failed',
            message: 'E2EE encrypted profile record write failed'
        });
        const store = transaction.objectStore(ENCRYPTED_RECORD_STORE_NAME);
        const commitTrustRevision = assertLoadedPinRowsUnchanged(store, encryptedRows.map((row) => ({
            ...row,
            recordStorageId: encryptedRecordStorageId({ ...scope, recordKey: row.recordKey })
        })), trustedRootPinLedger, (error) => { pinConflict = error; });
        const updatedAt = new Date().toISOString();
        recordStorageAccess('encrypted-record-write', encryptedRows.length);
        for (const encryptedRow of encryptedRows) {
            store.put({
                recordStorageId: encryptedRecordStorageId({ ...scope, recordKey: encryptedRow.recordKey }),
                serverProfileId: scope.serverProfileId,
                profileStorageId: scope.profileStorageId,
                recordKey: encryptedRow.recordKey,
                iv: encryptedRow.iv,
                ciphertext: encryptedRow.ciphertext,
                updatedAt
            });
        }
    });
    await commitAdoptingRootEquivalentPins(commit, payload.records, cryptoKey);
    return { recordKeys: encryptedRows.map((encryptedRow) => encryptedRow.recordKey) };
}

async function listEncryptedConversationCacheRecordKeys(payload) {
    requireExactObject(payload, ['keyPrefix'], 'listEncryptedConversationCacheRecordKeys payload');
    const keyPrefix = requireString(payload.keyPrefix, 'keyPrefix');
    const scope = activeProfilePayload();
    const prefix = `${scope.profileStorageId}:conversation-cache:${keyPrefix}`;
    const db = await ensureDbReady();
    return await new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME, 'readonly');
        const request = transaction.objectStore(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME).getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
        transaction.oncomplete = () => resolve({ recordKeys: request.result.map((key) => String(key).slice(`${scope.profileStorageId}:conversation-cache:`.length)) });
        transaction.onerror = () => reject(new Error('Encrypted conversation cache key enumeration failed', { cause: transaction.error }));
        transaction.onabort = () => reject(new Error('Encrypted conversation cache key enumeration aborted', { cause: transaction.error }));
    });
}

async function readConversationCacheRow(recordKey, row, cryptoKey) {
    try {
        return await decryptEncryptedConversationCacheRow(recordKey, row, cryptoKey);
    } catch (error) {
        if (!(error instanceof ValidationRefusal) && error?.name !== 'OperationError' && error?.code !== 'invalid_request') throw error;
        const refusal = error instanceof ValidationRefusal ? error : new ValidationRefusal('decrypt_failed', 'Stored conversation data could not be decrypted');
        const changed = await setAsideProfileRows([{ row, refusal }], ENCRYPTED_CONVERSATION_CACHE_STORE_NAME);
        if (changed) {
            const current = (await readEncryptedConversationCacheRows([recordKey]))[0];
            if (current) return await readConversationCacheRow(recordKey, current, cryptoKey);
        }
        throw { code: 'profile_record_unavailable', message: 'Stored conversation data is set aside and has been kept.' };
    }
}

async function readConversationCacheEntry(recordKey, row, cryptoKey) {
    try {
        const record = await readConversationCacheRow(recordKey, row, cryptoKey);
        return { recordKey, status: 'found', record };
    } catch (error) {
        if (error?.code !== 'profile_record_unavailable') throw error;
        return { recordKey, status: 'set-aside', record: null };
    }
}

async function readEncryptedConversationCacheRecords(payload) {
    requireExactObject(payload, ['recordKeys'], 'readEncryptedConversationCacheRecords payload');
    const recordKeys = requireRecordKeys(payload.recordKeys, 'recordKeys');
    const rows = await readEncryptedConversationCacheRows(recordKeys);
    const setAside = await readSetAsideProfileRecords(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME);
    const cryptoKey = await activeProfileCryptoKey();
    const records = [];
    for (let index = 0; index < recordKeys.length; index += 1) {
        const recordKey = recordKeys[index];
        const row = rows[index];
        if (row) {
            records.push(await readConversationCacheEntry(recordKey, row, cryptoKey));
        } else {
            const status = setAside.records.some(saved => saved.recordKey === recordKey) ? 'set-aside' : 'absent';
            records.push({ recordKey, status, record: null });
        }
    }
    return { records };
}

async function setAsideEncryptedConversationCacheRecord(payload) {
    requireExactObject(payload, ['recordKey', 'record', 'reason'], 'setAsideEncryptedConversationCacheRecord payload');
    const recordKey = requireString(payload.recordKey, 'recordKey');
    const reason = requireString(payload.reason, 'reason');
    const row = (await readEncryptedConversationCacheRows([recordKey]))[0];
    if (!row) return { status: 'absent' };
    const cryptoKey = await activeProfileCryptoKey();
    const record = await readConversationCacheRow(recordKey, row, cryptoKey);
    if (JSON.stringify(record) !== JSON.stringify(payload.record)) return { status: 'stale' };
    const changed = await setAsideProfileRows([{ row, refusal: new ValidationRefusal(reason, 'Outbox validation refused this record') }], ENCRYPTED_CONVERSATION_CACHE_STORE_NAME);
    return { status: changed ? 'stale' : 'archived' };
}

async function writeEncryptedConversationCacheRecords(payload) {
    requireExactObject(payload, ['records'], 'writeEncryptedConversationCacheRecords payload');
    if (!Array.isArray(payload.records) || payload.records.length === 0) {
        throw { code: 'invalid_request', message: 'records must be a non-empty array' };
    }
    const cryptoKey = await activeProfileCryptoKey();
    const encryptedRows = [];
    for (const [index, item] of payload.records.entries()) {
        requireExactObject(item, ['record', 'recordKey'], `records[${index}]`);
        const recordKey = requireString(item.recordKey, `records[${index}].recordKey`);
        if (item.record !== null && !isPlainObject(item.record)) {
            throw { code: 'invalid_request', message: `records[${index}].record must be an object` };
        }
        encryptedRows.push(item.record === null ? { recordKey, deleted: true } : await encryptConversationCacheEnvelope(recordKey, item.record, cryptoKey));
    }
    const scope = activeProfilePayload();
    const db = await ensureDbReady();
    await new Promise((resolve, reject) => {
        const transaction = db.transaction(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME, 'readwrite', { durability: 'strict' });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject({
            code: transaction.error?.name === 'QuotaExceededError' ? 'OUTBOX_STORAGE_FULL' : 'storage_write_failed',
            message: 'E2EE encrypted conversation cache record write failed'
        });
        transaction.onabort = () => reject({
            code: transaction.error?.name === 'QuotaExceededError' ? 'OUTBOX_STORAGE_FULL' : 'storage_write_failed',
            message: 'E2EE encrypted conversation cache record write failed'
        });
        const store = transaction.objectStore(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME);
        const updatedAt = new Date().toISOString();
        recordStorageAccess('encrypted-conversation-cache-write', encryptedRows.length);
        for (const encryptedRow of encryptedRows) {
            if (encryptedRow.deleted) {
                store.delete(encryptedConversationCacheStorageId({ ...scope, recordKey: encryptedRow.recordKey }));
                continue;
            }
            store.put({
                recordStorageId: encryptedConversationCacheStorageId({ ...scope, recordKey: encryptedRow.recordKey }),
                serverProfileId: scope.serverProfileId,
                profileStorageId: scope.profileStorageId,
                recordKey: encryptedRow.recordKey,
                iv: encryptedRow.iv,
                ciphertext: encryptedRow.ciphertext,
                updatedAt
            });
        }
    });
    return { recordKeys: encryptedRows.map((encryptedRow) => encryptedRow.recordKey) };
}

const DECRYPT_APPLICATION_EVENTS_ITEM_FIELDS = Object.freeze([
    'eventId',
    'deviceId',
    'roomId',
    'mlsGroupId',
    'mlsMessage',
    'aad',
    'identityAuthority'
]);

function canonicalJsonValue(value) {
    if (Array.isArray(value)) {
        return value.map(canonicalJsonValue);
    }
    if (isPlainObject(value)) {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, canonicalJsonValue(value[key])])
        );
    }
    return value;
}

function rawDecryptReceiptRecordKey(roomId, eventId) {
    return `${RAW_DECRYPT_RECEIPT_KEY_PREFIX}${encodeURIComponent(roomId)}:${encodeURIComponent(eventId)}`;
}

async function rawDecryptRequestDigest(event) {
    return await sha256Base64Url(
        new TextEncoder().encode(JSON.stringify(canonicalJsonValue(event)))
    );
}

function normalizeRawDecryptReceipt(record, expected) {
    requireExactObject(
        record,
        ['decrypted', 'eventId', 'requestDigest', 'roomId', 'version'],
        'rawDecryptReceipt'
    );
    if (
        record.roomId !== expected.roomId
        || record.eventId !== expected.eventId
        || record.requestDigest !== expected.requestDigest
    ) {
        return { mismatch: true };
    }
    requireExactObject(record.decrypted, ['epoch', 'mlsGroupId', 'plaintextJson'], 'rawDecryptReceipt.decrypted');
    return {
        outcome: {
            eventId: expected.eventId,
            status: 'decrypted',
            decrypted: {
                mlsGroupId: requireString(record.decrypted.mlsGroupId, 'rawDecryptReceipt.decrypted.mlsGroupId'),
                epoch: requireSafeInteger(record.decrypted.epoch, 'rawDecryptReceipt.decrypted.epoch'),
                plaintextJson: requireString(record.decrypted.plaintextJson, 'rawDecryptReceipt.decrypted.plaintextJson')
            }
        }
    };
}

async function recoverRawDecryptReceipt(request, row, cryptoKey) {
    let record;
    try {
        record = await readConversationCacheRow(request.recordKey, row, cryptoKey);
    } catch (error) {
        if (error?.code !== 'profile_record_unavailable') throw error;
        return { unavailable: true };
    }
    return normalizeRawDecryptReceipt(record, {
        roomId: request.event.roomId,
        eventId: request.event.eventId,
        requestDigest: request.requestDigest
    });
}

function unavailableReceiptOutcome(eventId) {
    return { eventId, status: 'failed', error: { code: 'profile_record_unavailable', message: 'Stored conversation data is set aside and has been kept.' } };
}

function normalizeStagedDecryptOutcome(outcome, expectedEventId, index) {
    if (!isPlainObject(outcome) || outcome.eventId !== expectedEventId) {
        throw { code: 'invalid_native_result', message: `staged decrypt outcome ${index} eventId does not match` };
    }
    if (outcome.status === 'decrypted') {
        requireExactObject(outcome, ['decrypted', 'eventId', 'status'], `stagedDecrypt.outcomes[${index}]`);
        requireExactObject(
            outcome.decrypted,
            ['epoch', 'mlsGroupId', 'plaintextJson'],
            `stagedDecrypt.outcomes[${index}].decrypted`
        );
        return {
            eventId: expectedEventId,
            status: 'decrypted',
            decrypted: {
                mlsGroupId: requireString(outcome.decrypted.mlsGroupId, `stagedDecrypt.outcomes[${index}].decrypted.mlsGroupId`),
                epoch: requireSafeInteger(outcome.decrypted.epoch, `stagedDecrypt.outcomes[${index}].decrypted.epoch`),
                plaintextJson: requireString(outcome.decrypted.plaintextJson, `stagedDecrypt.outcomes[${index}].decrypted.plaintextJson`)
            }
        };
    }
    if (outcome.status === 'failed') {
        requireExactObject(outcome, ['error', 'eventId', 'status'], `stagedDecrypt.outcomes[${index}]`);
        requireExactObject(outcome.error, ['code', 'message'], `stagedDecrypt.outcomes[${index}].error`);
        return {
            eventId: expectedEventId,
            status: 'failed',
            error: {
                code: requireString(outcome.error.code, `stagedDecrypt.outcomes[${index}].error.code`),
                message: requireString(outcome.error.message, `stagedDecrypt.outcomes[${index}].error.message`)
            }
        };
    }
    throw { code: 'invalid_native_result', message: `staged decrypt outcome ${index} status is invalid` };
}

async function commitStagedDecryptRows(storageChanges, receipts) {
    const scope = activeProfilePayload();
    const normalized = composeProfileStorageChanges([...scope.pendingStorageChanges, storageChanges]);
    const cryptoKey = await activeProfileCryptoKey();
    const encryptedProfileRows = [];
    for (const put of normalized.puts) {
        recordStoragePutBytes(JSON.stringify(put.record).length);
        encryptedProfileRows.push(await encryptRecordEnvelope(put.recordKey, put.record, cryptoKey));
    }
    const encryptedReceiptRows = [];
    for (const receipt of receipts) {
        encryptedReceiptRows.push(await encryptConversationCacheEnvelope(receipt.recordKey, receipt.record, cryptoKey));
    }
    const db = await ensureDbReady();
    const commit = () => new Promise((resolve, reject) => {
        const transaction = db.transaction(
            [ENCRYPTED_RECORD_STORE_NAME, ENCRYPTED_CONVERSATION_CACHE_STORE_NAME],
            'readwrite',
            { durability: 'strict' }
        );
        let pinConflict = null;
        transaction.oncomplete = () => {
            commitTrustRevision();
            trustedRootPinLedger.recordRows(encryptedProfileRows);
            resolve();
        };
        transaction.onerror = () => reject(pinConflict ?? {
            code: 'storage_write_failed',
            message: 'E2EE staged decrypt profile and receipt commit failed'
        });
        transaction.onabort = () => reject(pinConflict ?? {
            code: 'storage_write_failed',
            message: 'E2EE staged decrypt profile and receipt commit failed'
        });
        const profileStore = transaction.objectStore(ENCRYPTED_RECORD_STORE_NAME);
        const receiptStore = transaction.objectStore(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME);
        const commitTrustRevision = assertLoadedPinRowsUnchanged(profileStore, encryptedProfileRows.map((row) => ({
            ...row,
            recordStorageId: encryptedRecordStorageId({ ...scope, recordKey: row.recordKey })
        })), trustedRootPinLedger, (error) => { pinConflict = error; }, normalized.deletes);
        const updatedAt = new Date().toISOString();
        recordStorageAccess('encrypted-record-storage-changes', normalized.puts.length + normalized.deletes.length);
        recordStorageAccess('encrypted-conversation-cache-write', encryptedReceiptRows.length);
        for (const encryptedRow of encryptedProfileRows) {
            profileStore.put({
                recordStorageId: encryptedRecordStorageId({ ...scope, recordKey: encryptedRow.recordKey }),
                serverProfileId: scope.serverProfileId,
                profileStorageId: scope.profileStorageId,
                recordKey: encryptedRow.recordKey,
                iv: encryptedRow.iv,
                ciphertext: encryptedRow.ciphertext,
                updatedAt
            });
        }
        for (const recordKey of normalized.deletes) {
            profileStore.delete(encryptedRecordStorageId({ ...scope, recordKey }));
        }
        for (const encryptedRow of encryptedReceiptRows) {
            receiptStore.put({
                recordStorageId: encryptedConversationCacheStorageId({ ...scope, recordKey: encryptedRow.recordKey }),
                serverProfileId: scope.serverProfileId,
                profileStorageId: scope.profileStorageId,
                recordKey: encryptedRow.recordKey,
                iv: encryptedRow.iv,
                ciphertext: encryptedRow.ciphertext,
                updatedAt
            });
        }
    });
    await commitAdoptingRootEquivalentPins(commit, normalized.puts, cryptoKey);
    scope.pendingStorageChanges = [];
}

async function decryptApplicationEvents(payload) {
    requireExactObject(payload, ['events'], 'decryptApplicationEvents payload');
    if (!Array.isArray(payload.events) || payload.events.length === 0) {
        throw { code: 'invalid_request', message: 'events must be a non-empty array' };
    }
    const normalizedEvents = [];
    const seenEventIds = new Set();
    let batchScope = null;
    for (const [index, item] of payload.events.entries()) {
        requireExactObject(item, DECRYPT_APPLICATION_EVENTS_ITEM_FIELDS, `events[${index}]`);
        const normalized = {
            eventId: requireString(item.eventId, `events[${index}].eventId`),
            deviceId: requireString(item.deviceId, `events[${index}].deviceId`),
            roomId: requireString(item.roomId, `events[${index}].roomId`),
            mlsGroupId: requireString(item.mlsGroupId, `events[${index}].mlsGroupId`),
            mlsMessage: requireString(item.mlsMessage, `events[${index}].mlsMessage`),
            aad: item.aad,
            identityAuthority: item.identityAuthority
        };
        if (!isPlainObject(normalized.aad) || !isPlainObject(normalized.identityAuthority)) {
            throw { code: 'invalid_request', message: `events[${index}] MLS metadata must be objects` };
        }
        if (seenEventIds.has(normalized.eventId)) {
            throw { code: 'invalid_request', message: `events[${index}].eventId is duplicated` };
        }
        seenEventIds.add(normalized.eventId);
        const scopeKey = `${normalized.deviceId}\u0000${normalized.roomId}\u0000${normalized.mlsGroupId}`;
        if (batchScope === null) {
            batchScope = scopeKey;
        } else if (batchScope !== scopeKey) {
            throw { code: 'invalid_request', message: 'events must target one device, room, and MLS group' };
        }
        normalizedEvents.push(normalized);
    }

    const receiptRequests = await Promise.all(normalizedEvents.map(async (event) => ({
        event,
        recordKey: rawDecryptReceiptRecordKey(event.roomId, event.eventId),
        requestDigest: await rawDecryptRequestDigest(event)
    })));
    const receiptRows = await readEncryptedConversationCacheRows(
        receiptRequests.map((request) => request.recordKey)
    );
    const cryptoKey = await activeProfileCryptoKey();
    const outcomes = new Array(normalizedEvents.length).fill(null);
    const stagedIndexes = [];
    const archivedReceipts = await readSetAsideProfileRecords(ENCRYPTED_CONVERSATION_CACHE_STORE_NAME);
    for (let index = 0; index < receiptRequests.length; index += 1) {
        const request = receiptRequests[index];
        const row = receiptRows[index];
        if (!row && archivedReceipts.records.some(saved => saved.recordKey === request.recordKey)) {
            outcomes[index] = unavailableReceiptOutcome(request.event.eventId);
            continue;
        }
        if (!row) {
            stagedIndexes.push(index);
            continue;
        }
        const recovered = await recoverRawDecryptReceipt(request, row, cryptoKey);
        if (recovered.unavailable) {
            outcomes[index] = unavailableReceiptOutcome(request.event.eventId);
            continue;
        }
        if (recovered.outcome) {
            outcomes[index] = recovered.outcome;
            continue;
        }
        if (recovered.mismatch) {
            outcomes[index] = {
                eventId: request.event.eventId,
                status: 'failed',
                error: {
                    code: 'decrypt_receipt_mismatch',
                    message: 'stored decrypt receipt does not match the request'
                }
            };
            continue;
        }
        stagedIndexes.push(index);
    }
    if (stagedIndexes.length === 0) {
        return { outcomes };
    }

    const staged = stageDecryptApplicationEvents({
        events: stagedIndexes.map((index) => normalizedEvents[index])
    });
    const stageId = requireString(staged?.stageId, 'stagedDecrypt.stageId');
    try {
        if (!Array.isArray(staged.outcomes) || staged.outcomes.length !== stagedIndexes.length) {
            throw { code: 'invalid_native_result', message: 'staged decrypt outcome count does not match' };
        }
        const successfulReceipts = [];
        for (let stagedIndex = 0; stagedIndex < stagedIndexes.length; stagedIndex += 1) {
            const resultIndex = stagedIndexes[stagedIndex];
            const event = normalizedEvents[resultIndex];
            const outcome = normalizeStagedDecryptOutcome(
                staged.outcomes[stagedIndex],
                event.eventId,
                stagedIndex
            );
            outcomes[resultIndex] = outcome;
            if (outcome.status === 'decrypted') {
                const request = receiptRequests[resultIndex];
                successfulReceipts.push({
                    recordKey: request.recordKey,
                    record: {
                        version: RAW_DECRYPT_RECEIPT_VERSION,
                        roomId: event.roomId,
                        eventId: event.eventId,
                        requestDigest: request.requestDigest,
                        decrypted: outcome.decrypted
                    }
                });
            }
        }
        if (successfulReceipts.length === 0) {
            discardStagedDecryptBatch({ stageId });
            return { outcomes };
        }
        await commitStagedDecryptRows(staged.storageChanges, successfulReceipts);
        finalizeStagedDecryptBatch({ stageId });
        return { outcomes };
    } catch (error) {
        try {
            discardStagedDecryptBatch({ stageId });
        } catch (discardError) {
            throw new AggregateError(
                [error, discardError],
                'E2EE staged decrypt failed and staged state cleanup failed'
            );
        }
        throw error;
    }
}

async function invokeWasm(method, payload) {
    await ensureWasmReady();
    if (method === 'initializeProfileStorage') {
        activeProfileStorage = {
            serverProfileId: payload.serverProfileId,
            profileStorageId: payload.profileStorageId,
            storageKey: requireBase64Url(payload.sealedStorageKey, 'sealedStorageKey'),
            pendingStorageChanges: []
        };
        while (true) {
            trustedRootPinLedger = createTrustedRootPinLedger();
            const { records, migratableRecords, sourceRows, unavailableRecordKeys } = await readAllEncryptedProfileRecordsForActiveProfile();
            if (migratableRecords.length > 0) {
                const migration = migrateProfileRecordsToV3({ serverProfileId: payload.serverProfileId,
                    profileStorageId: payload.profileStorageId, records: [...migratableRecords, ...records] });
                await applyEncryptedProfileStorageChanges(migration.storageChanges);
                const failedKeys = new Set(migration.migrationFailures.map(item => item.recordKey));
                await setAsideProfileRows(sourceRows.filter(row => failedKeys.has(row.recordKey)).map(row => ({ row,
                    refusal: new ValidationRefusal('record_invalid', 'MLS state migration failed') })));
                continue;
            }
            const result = METHOD_TABLE[method]({ ...payload, storedProfileRecords: records, unavailableRecordKeys });
            if (result.restoreFailures.length > 0) {
                const failedKeys = new Set(result.restoreFailures.map(item => item.recordKey));
                const failedRows = sourceRows.filter(row => failedKeys.has(row.recordKey));
                if (await setAsideProfileRows(failedRows.map(row => ({ row, refusal: new ValidationRefusal(
                    result.restoreFailures.find(item => item.recordKey === row.recordKey).code === 'dependency_unavailable'
                        ? 'dependency_unavailable' : 'record_invalid', 'Native profile validation refused this record') })))) continue;
            }
            await reopenRecoveryCustody();
            const setAside = await readSetAsideProfileRecords();
            const restoredKeys = new Set(records.map(item => item.recordKey));
            result.restoreFailures.forEach(item => restoredKeys.delete(item.recordKey));
            return { ...result, unavailableRecordKeys: [...new Set(setAside.records.map(row => row.recordKey))].filter(key => !restoredKeys.has(key)), setAsideCount: setAside.count };
        }
    }

    const result = METHOD_TABLE[method](payload);
    const changesProfileStorage = PROFILE_STORAGE_CHANGE_METHODS.has(method);
    if (changesProfileStorage && result.storageChanges) {
        await applyEncryptedProfileStorageChanges(result.storageChanges);
        const publicResult = { ...result };
        delete publicResult.storageChanges;
        return publicResult;
    }

    return result;
}

function enqueueWorkerOperation(task) {
    workerOperationQueueDepth += 1;
    const operation = workerOperationQueue
        .catch(() => {})
        .then(() => {
            workerOperationQueueDepth -= 1;
            return task();
        });
    workerOperationQueue = operation.catch(() => {});
    return operation;
}

let engineStopped = false;

function isWasmTrap(error) {
    return error instanceof WebAssembly.RuntimeError || (error instanceof AggregateError && error.errors.some(isWasmTrap));
}

async function handleWorkerMessage(message, diagnostics) {
    diagnostics.workerDequeuedAt = nowMs();
    diagnostics.executeStartedAt = diagnostics.workerDequeuedAt;
    diagnostics.memoryBefore = createMemorySnapshot();
    activeOperationDiagnostics = diagnostics;
    let result;
    try {
        if (engineStopped) throw { code: 'e2ee_worker_crashed', message: 'E2EE engine stopped after a failure' };
        assertExactEnvelope(message);
        result = await invokeWasm(message.method, message.payload);
        return result;
    } finally {
        diagnostics.executeEndedAt = nowMs();
        diagnostics.memoryAfter = createMemorySnapshot();
        activeOperationDiagnostics = null;
    }
}

async function postWorkerSuccess(message, diagnostics) {
    const result = await handleWorkerMessage(message, diagnostics);
    self.postMessage({
        requestId: message.requestId,
        ok: true,
        result,
        diagnostics: finalizeOperationDiagnostics(diagnostics)
    });
}

function postWorkerFailure(message, diagnostics, error) {
    if (isWasmTrap(error) && isPlainObject(message) && typeof message.requestId === 'string') {
        engineStopped = true;
        self.postMessage({ type: 'worker-crashed', reason: 'wasm-trap', requestId: message.requestId });
        return;
    }
    const failure = sanitizeError(error);
    diagnostics.errorCode = failure.code;
    if (diagnostics.executeEndedAt === null) {
        diagnostics.executeEndedAt = nowMs();
    }
    self.postMessage({
        requestId: isPlainObject(message) && typeof message.requestId === 'string' ? message.requestId : '',
        ok: false,
        error: {
            code: failure.code,
            message: `E2EE worker ${diagnostics.method} failed: ${failure.message}`
        },
        diagnostics: finalizeOperationDiagnostics(diagnostics)
    });
}

self.onmessage = (event) => {
    const message = event.data;
    const diagnostics = createOperationDiagnostics(message, nowMs(), workerOperationQueueDepth + 1);
    enqueueWorkerOperation(() => postWorkerSuccess(message, diagnostics))
        .catch((error) => postWorkerFailure(message, diagnostics, error));
};

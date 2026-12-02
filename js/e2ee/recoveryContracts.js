import { parseUuidId, parseBetterAuthId, parseServerProfileId, parseOpaqueCredentialId, nullableId } from '../../shared/idFamilyContract.mjs';
export const E2EE_PROTOCOL = 'speakeasy-e2ee-v1';
export const E2EE_MLS_PROTOCOL_VERSION = 'mls-1.0';
export const E2EE_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';
export const E2EE_RECOVERY_PROTOCOL = 'speakeasy-recovery-v1';
export const E2EE_RECOVERY_PAYLOAD_VERSION = 'speakeasy-recovery-payload-v1';
export const DEVICE_IDENTITY_READY_EVENT = 'e2ee-device-identity-ready';
export const DEVICE_LINKING_STATE_CHANGED_EVENT = 'e2ee-device-linking-state-changed';
export const RECOVERY_STATE_CHANGED_EVENT = 'e2ee-recovery-state-changed';
// Recovery backup contents are user-identity/device state only (MLS group
// state is contract-forbidden), so device linking state is the dirty signal.
export const RECOVERY_INITIAL_BACKUP_REASON = 'recovery-registration-complete';
export const RECOVERY_REGISTRATION_MISMATCH_CODE = 'recovery_registration_mismatch';
export const E2EE_STALE_RECOVERY_OPERATION_CODE = 'E2EE_STALE_RECOVERY_OPERATION';
export const RECOVERY_BACKUP_IDLE_FLUSH_MS = 30 * 1000;
export const RECOVERY_BACKUP_MAX_DELAY_MS = 5 * 60 * 1000;
export const SOURCE = 'client-v2-e2ee-recovery-backup-manager';

export const BASE_CONTRACT_FIELDS = Object.freeze([
    'serverProfileId',
    'protocol',
    'ciphersuite',
    'mlsProtocolVersion'
]);
export const RECOVERY_METADATA_FIELDS = Object.freeze([
    'serverProfileId',
    'recoveryProtocol',
    'policy',
    'allowedModes',
    'allowedProviderTrust',
    'allowedSecretKinds',
    'secretPolicies',
    'allowedFailurePolicies',
    'failurePolicies',
    'thresholdApprovalTtlHoursOptions',
    'allowedAuthGates',
    'allowedIdentityKeyModes',
    'allowedRotationAccessBehaviors',
    'providers',
    'records',
    'latestBackup',
    'consentRequirements',
    'thresholdRequests',
    'rootEscrowStatus',
    'securityNotices',
    'historyRestores'
]);
export const ROOT_ESCROW_STATUS_FIELDS = Object.freeze([
    'serverProfileId',
    'rootGeneration',
    'hasActiveEscrowBlob'
]);
export const RECOVERY_POLICY_FIELDS = Object.freeze([
    'source',
    'defaultMode',
    'defaultProviderId',
    'defaultProviderTrust',
    'defaultSecretKind',
    'defaultFailurePolicy',
    'defaultAuthGate',
    'defaultIdentityKeyMode',
    'defaultRotationAccessBehavior',
    'maxBackupBytes',
    'maxRetainedGenerations',
    'threshold',
    'defaultThresholdApprovalTtlHours',
    'updatedAt'
]);
export const RECOVERY_RECORD_FIELDS = Object.freeze([
    'recordId',
    'serverProfileId',
    'recoveryMode',
    'providerId',
    'providerTrust',
    'secretKind',
    'failurePolicy',
    'authGate',
    'identityKeyMode',
    'rotationAccessBehavior',
    'backupQuotaBytes',
    'opaqueCredentialIdentifier',
    'state',
    'createdAt',
    'updatedAt'
]);
export const RECOVERY_BACKUP_FIELDS = Object.freeze([
    'recoveryProtocol',
    'serverProfileId',
    'backupId',
    'recordId',
    'recoveryGeneration',
    'recoveryMode',
    'ciphertextSizeBytes',
    'ciphertextSha256',
    'backupNonce',
    'aadSha256',
    'signedByDeviceId',
    'backupSignature',
    'retentionState',
    'createdAt',
    'compactedAt'
]);
export const RECOVERY_SECRET_POLICY_FIELDS = Object.freeze([
    'secretKind',
    'secretFormat',
    'minLength',
    'maxLength'
]);
export const RECOVERY_FAILURE_POLICY_FIELDS = Object.freeze([
    'failurePolicy',
    'maxAttempts',
    'backoffSeconds'
]);
export const RECOVERY_CONSENT_REQUIREMENT_FIELDS = Object.freeze([
    'consentId',
    'recordId',
    'consentKind',
    'oldValue',
    'newValue',
    'consentState',
    'createdAt',
    'decidedAt'
]);
export const THRESHOLD_RECOVERY_REQUEST_FIELDS = Object.freeze([
    'requestId',
    'recordId',
    'userId',
    'serverProfileId',
    'recoveryGeneration',
    'requestedApprovalTtlHours',
    'requestState',
    'createdAt',
    'expiresAt',
    'consumedAt'
]);
export const THRESHOLD_RECOVERY_APPROVAL_FIELDS = Object.freeze([
    'approvalId',
    'requestId',
    'recordId',
    'userId',
    'approvedByUserId',
    'approvalState',
    'createdAt',
    'expiresAt',
    'consumedAt',
    'revokedAt'
]);
export const RECOVERY_SECURITY_NOTICE_FIELDS = Object.freeze([
    'noticeId',
    'recordId',
    'noticeKind',
    'visibleNotice',
    'encryptedNoticeRef',
    'createdAt'
]);
export const RESTORE_RESULT_FIELDS = Object.freeze([
    'identityKeyMode',
    'restoredDeviceId',
    'recoveryGeneration',
    'importedGroupCount',
    'importedHistoryChunkCount',
    'importedAttachmentKeyCount',
    'replacementId',
    'rekeyedRoomIds',
    'revokedDeviceIds',
    'requiresPostRecoveryRekey',
    'requiresHistoryReadd'
]);

export function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[RecoveryBackupManager] ${label} is required`);
    }
    return value;
}

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

export function assertPlainObject(value, label) {
    if (!isPlainObject(value)) {
        throw new Error(`[RecoveryBackupManager] ${label} must be an object`);
    }
}

export function requirePlainObject(value, label) {
    assertPlainObject(value, label);
    return value;
}

export function assertExactObject(value, fields, label) {
    assertPlainObject(value, label);
    const expected = [...fields].sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new Error(`[RecoveryBackupManager] ${label} shape is invalid`);
    }
}

export function requireArray(value, fieldName) {
    if (!Array.isArray(value)) {
        throw new Error(`[RecoveryBackupManager] ${fieldName} must be an array`);
    }
    return value;
}

export function requireString(value, fieldName) {
    if (typeof value !== 'string') {
        throw new Error(`[RecoveryBackupManager] ${fieldName} is required`);
    }
    const normalized = value;
    if (!normalized) {
        throw new Error(`[RecoveryBackupManager] ${fieldName} is required`);
    }
    return normalized;
}

export function requireNullableString(value, fieldName) {
    if (value === null) {
        return null;
    }
    return requireString(value, fieldName);
}

export function requireSafeInteger(value, fieldName, min = 0, max = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`[RecoveryBackupManager] ${fieldName} must be a safe integer`);
    }
    return value;
}

export function validateBase64Url(value, fieldName) {
    const normalized = requireString(value, fieldName);
    if (normalized.includes('=') || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
        throw new Error(`[RecoveryBackupManager] ${fieldName} must be unpadded base64url`);
    }
    return normalized;
}

export function validateBoundedBase64Url(value, fieldName, { minBytes, maxBytes }) {
    const normalized = validateBase64Url(value, fieldName);
    if (
        !Number.isSafeInteger(minBytes)
        || !Number.isSafeInteger(maxBytes)
        || minBytes < 1
        || maxBytes < minBytes
    ) {
        throw new Error(`[RecoveryBackupManager] ${fieldName} base64url contract is invalid`);
    }
    if (normalized.length > Math.ceil(maxBytes * 4 / 3)) {
        throw new Error(`[RecoveryBackupManager] ${fieldName} exceeds ${maxBytes} bytes`);
    }
    const padding = (4 - (normalized.length % 4)) % 4;
    const decodedBytes = ((normalized.length + padding) / 4 * 3) - padding;
    if (decodedBytes < minBytes || decodedBytes > maxBytes) {
        throw new Error(`[RecoveryBackupManager] ${fieldName} decoded length is invalid`);
    }
    return normalized;
}

export function normalizeResponseData(response, expectedEvent) {
    assertPlainObject(response, `${expectedEvent} response`);
    if (response.event !== expectedEvent) {
        throw new Error(`[RecoveryBackupManager] expected ${expectedEvent} response`);
    }
    assertPlainObject(response.data, `${expectedEvent} response data`);
    return response.data;
}

export function normalizePolicy(policy) {
    assertExactObject(policy, RECOVERY_POLICY_FIELDS, 'recovery policy');
    return Object.freeze({
        source: requireString(policy.source, 'policy.source'),
        defaultMode: requireString(policy.defaultMode, 'policy.defaultMode'),
        defaultProviderId: nullableId(parseUuidId)(policy.defaultProviderId, 'policy.defaultProviderId'),
        defaultProviderTrust: requireString(policy.defaultProviderTrust, 'policy.defaultProviderTrust'),
        defaultSecretKind: requireString(policy.defaultSecretKind, 'policy.defaultSecretKind'),
        defaultFailurePolicy: requireString(policy.defaultFailurePolicy, 'policy.defaultFailurePolicy'),
        defaultAuthGate: requireString(policy.defaultAuthGate, 'policy.defaultAuthGate'),
        defaultIdentityKeyMode: requireString(policy.defaultIdentityKeyMode, 'policy.defaultIdentityKeyMode'),
        defaultRotationAccessBehavior: requireString(
            policy.defaultRotationAccessBehavior,
            'policy.defaultRotationAccessBehavior'
        ),
        maxBackupBytes: requireSafeInteger(
            policy.maxBackupBytes,
            'policy.maxBackupBytes',
            1,
            RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
        ),
        maxRetainedGenerations: requireSafeInteger(policy.maxRetainedGenerations, 'policy.maxRetainedGenerations', 1),
        threshold: Object.freeze({
            k: policy.threshold?.k === null ? null : requireSafeInteger(policy.threshold?.k, 'policy.threshold.k', 1),
            n: policy.threshold?.n === null ? null : requireSafeInteger(policy.threshold?.n, 'policy.threshold.n', 1)
        }),
        defaultThresholdApprovalTtlHours: requireSafeInteger(
            policy.defaultThresholdApprovalTtlHours,
            'policy.defaultThresholdApprovalTtlHours',
            1
        ),
        updatedAt: requireString(policy.updatedAt, 'policy.updatedAt')
    });
}

export function normalizeRecord(record) {
    assertExactObject(record, RECOVERY_RECORD_FIELDS, 'recovery record');
    return Object.freeze({
        recordId: parseUuidId(record.recordId, 'record.recordId'),
        serverProfileId: parseServerProfileId(record.serverProfileId, 'record.serverProfileId'),
        recoveryMode: requireString(record.recoveryMode, 'record.recoveryMode'),
        providerId: nullableId(parseUuidId)(record.providerId, 'record.providerId'),
        providerTrust: requireString(record.providerTrust, 'record.providerTrust'),
        secretKind: requireString(record.secretKind, 'record.secretKind'),
        failurePolicy: requireString(record.failurePolicy, 'record.failurePolicy'),
        authGate: requireString(record.authGate, 'record.authGate'),
        identityKeyMode: requireString(record.identityKeyMode, 'record.identityKeyMode'),
        rotationAccessBehavior: requireString(record.rotationAccessBehavior, 'record.rotationAccessBehavior'),
        backupQuotaBytes: requireSafeInteger(
            record.backupQuotaBytes,
            'record.backupQuotaBytes',
            1,
            RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
        ),
        opaqueCredentialIdentifier: parseOpaqueCredentialId(record.opaqueCredentialIdentifier, 'record.opaqueCredentialIdentifier'),
        state: requireString(record.state, 'record.state'),
        createdAt: requireString(record.createdAt, 'record.createdAt'),
        updatedAt: requireString(record.updatedAt, 'record.updatedAt')
    });
}

export function recoveryBackupMismatch(cause) {
    return Object.assign(new Error('Restore stopped because the backup did not match the one you selected. Refresh and review the latest backup before trying again.', { cause }), {
        code: 'recovery_backup_mismatch'
    });
}

export function normalizeBackup(backup) {
    if (backup === null) {
        return null;
    }
    assertExactObject(backup, RECOVERY_BACKUP_FIELDS, 'recovery backup');
    if (backup.recoveryProtocol !== E2EE_RECOVERY_PROTOCOL) {
        throw new Error('[RecoveryBackupManager] recovery backup protocol is not supported');
    }
    return Object.freeze({
        recoveryProtocol: backup.recoveryProtocol,
        serverProfileId: parseServerProfileId(backup.serverProfileId, 'backup.serverProfileId'),
        backupId: parseUuidId(backup.backupId, 'backup.backupId'),
        recordId: parseUuidId(backup.recordId, 'backup.recordId'),
        recoveryGeneration: requireSafeInteger(backup.recoveryGeneration, 'backup.recoveryGeneration', 1),
        recoveryMode: requireString(backup.recoveryMode, 'backup.recoveryMode'),
        ciphertextSizeBytes: requireSafeInteger(
            backup.ciphertextSizeBytes,
            'backup.ciphertextSizeBytes',
            1,
            RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
        ),
        ciphertextSha256: validateBoundedBase64Url(backup.ciphertextSha256, 'backup.ciphertextSha256', {
            minBytes: RECOVERY_SHA256_BYTES,
            maxBytes: RECOVERY_SHA256_BYTES
        }),
        backupNonce: validateBoundedBase64Url(backup.backupNonce, 'backup.backupNonce', {
            minBytes: RECOVERY_BACKUP_NONCE_BYTES,
            maxBytes: RECOVERY_BACKUP_NONCE_BYTES
        }),
        aadSha256: validateBoundedBase64Url(backup.aadSha256, 'backup.aadSha256', {
            minBytes: RECOVERY_SHA256_BYTES,
            maxBytes: RECOVERY_SHA256_BYTES
        }),
        signedByDeviceId: parseUuidId(backup.signedByDeviceId, 'backup.signedByDeviceId'),
        backupSignature: validateBoundedBase64Url(backup.backupSignature, 'backup.backupSignature', {
            minBytes: RECOVERY_ED25519_SIGNATURE_BYTES,
            maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES
        }),
        retentionState: requireString(backup.retentionState, 'backup.retentionState'),
        createdAt: requireString(backup.createdAt, 'backup.createdAt'),
        compactedAt: requireNullableString(backup.compactedAt, 'backup.compactedAt')
    });
}

export function normalizeSecretPolicy(policy) {
    assertExactObject(policy, RECOVERY_SECRET_POLICY_FIELDS, 'recovery secret policy');
    const minLength = requireSafeInteger(policy.minLength, 'secretPolicy.minLength', 1);
    const maxLength = requireSafeInteger(policy.maxLength, 'secretPolicy.maxLength', minLength);
    if (maxLength < minLength) {
        throw new Error('[RecoveryBackupManager] secretPolicy.maxLength must be at least minLength');
    }
    return Object.freeze({
        secretKind: requireString(policy.secretKind, 'secretPolicy.secretKind'),
        secretFormat: requireString(policy.secretFormat, 'secretPolicy.secretFormat'),
        minLength,
        maxLength
    });
}

export function normalizeFailurePolicy(policy) {
    assertExactObject(policy, RECOVERY_FAILURE_POLICY_FIELDS, 'recovery failure policy');
    return Object.freeze({
        failurePolicy: requireString(policy.failurePolicy, 'failurePolicy.failurePolicy'),
        maxAttempts: requireSafeInteger(policy.maxAttempts, 'failurePolicy.maxAttempts', 1),
        backoffSeconds: requireSafeInteger(policy.backoffSeconds, 'failurePolicy.backoffSeconds', 0)
    });
}

export function normalizeConsentRequirement(consent) {
    assertExactObject(consent, RECOVERY_CONSENT_REQUIREMENT_FIELDS, 'recovery consent requirement');
    return Object.freeze({
        consentId: parseUuidId(consent.consentId, 'consent.consentId'),
        recordId: parseUuidId(consent.recordId, 'consent.recordId'),
        consentKind: requireString(consent.consentKind, 'consent.consentKind'),
        oldValue: requireString(consent.oldValue, 'consent.oldValue'),
        newValue: requireString(consent.newValue, 'consent.newValue'),
        consentState: requireString(consent.consentState, 'consent.consentState'),
        createdAt: requireString(consent.createdAt, 'consent.createdAt'),
        decidedAt: requireNullableString(consent.decidedAt, 'consent.decidedAt')
    });
}

export function normalizeThresholdRecoveryRequest(request) {
    assertExactObject(request, THRESHOLD_RECOVERY_REQUEST_FIELDS, 'threshold recovery request');
    return Object.freeze({
        requestId: parseUuidId(request.requestId, 'thresholdRequest.requestId'),
        recordId: parseUuidId(request.recordId, 'thresholdRequest.recordId'),
        userId: parseBetterAuthId(request.userId, 'thresholdRequest.userId'),
        serverProfileId: parseServerProfileId(request.serverProfileId, 'thresholdRequest.serverProfileId'),
        recoveryGeneration: requireSafeInteger(
            request.recoveryGeneration,
            'thresholdRequest.recoveryGeneration',
            1
        ),
        requestedApprovalTtlHours: requireSafeInteger(
            request.requestedApprovalTtlHours,
            'thresholdRequest.requestedApprovalTtlHours',
            1
        ),
        requestState: requireString(request.requestState, 'thresholdRequest.requestState'),
        createdAt: requireString(request.createdAt, 'thresholdRequest.createdAt'),
        expiresAt: requireString(request.expiresAt, 'thresholdRequest.expiresAt'),
        consumedAt: requireNullableString(request.consumedAt, 'thresholdRequest.consumedAt')
    });
}

export function normalizeThresholdRecoveryApproval(approval) {
    assertExactObject(approval, THRESHOLD_RECOVERY_APPROVAL_FIELDS, 'threshold recovery approval');
    return Object.freeze({
        approvalId: parseUuidId(approval.approvalId, 'thresholdApproval.approvalId'),
        requestId: parseUuidId(approval.requestId, 'thresholdApproval.requestId'),
        recordId: parseUuidId(approval.recordId, 'thresholdApproval.recordId'),
        userId: parseBetterAuthId(approval.userId, 'thresholdApproval.userId'),
        approvedByUserId: parseBetterAuthId(approval.approvedByUserId, 'thresholdApproval.approvedByUserId'),
        approvalState: requireString(approval.approvalState, 'thresholdApproval.approvalState'),
        createdAt: requireString(approval.createdAt, 'thresholdApproval.createdAt'),
        expiresAt: requireString(approval.expiresAt, 'thresholdApproval.expiresAt'),
        consumedAt: requireNullableString(approval.consumedAt, 'thresholdApproval.consumedAt'),
        revokedAt: requireNullableString(approval.revokedAt, 'thresholdApproval.revokedAt')
    });
}

export function normalizeSecurityNotice(notice) {
    assertExactObject(notice, RECOVERY_SECURITY_NOTICE_FIELDS, 'recovery security notice');
    return Object.freeze({
        noticeId: parseUuidId(notice.noticeId, 'securityNotice.noticeId'),
        recordId: nullableId(parseUuidId)(notice.recordId, 'securityNotice.recordId'),
        noticeKind: requireString(notice.noticeKind, 'securityNotice.noticeKind'),
        visibleNotice: requireString(notice.visibleNotice, 'securityNotice.visibleNotice'),
        encryptedNoticeRef: requireString(notice.encryptedNoticeRef, 'securityNotice.encryptedNoticeRef'),
        createdAt: requireString(notice.createdAt, 'securityNotice.createdAt')
    });
}

export function normalizeProviderAssertion(assertion) {
    if (assertion === null) {
        return null;
    }
    assertPlainObject(assertion, 'provider assertion');
    return Object.freeze({
        assertionVersion: requireString(assertion.assertionVersion, 'providerAssertion.assertionVersion'),
        providerId: parseUuidId(assertion.providerId, 'providerAssertion.providerId'),
        providerKind: requireString(assertion.providerKind, 'providerAssertion.providerKind'),
        checkKind: requireString(assertion.checkKind, 'providerAssertion.checkKind'),
        serverProfileId: parseServerProfileId(assertion.serverProfileId, 'providerAssertion.serverProfileId'),
        userId: parseBetterAuthId(assertion.userId, 'providerAssertion.userId'),
        recordId: parseUuidId(assertion.recordId, 'providerAssertion.recordId'),
        recoveryGeneration: assertion.recoveryGeneration === null
            ? null
            : requireSafeInteger(assertion.recoveryGeneration, 'providerAssertion.recoveryGeneration', 1),
        decision: requireString(assertion.decision, 'providerAssertion.decision'),
        quorumK: assertion.quorumK === null ? null : requireSafeInteger(assertion.quorumK, 'providerAssertion.quorumK', 1),
        quorumN: assertion.quorumN === null ? null : requireSafeInteger(assertion.quorumN, 'providerAssertion.quorumN', 1),
        evidenceSha256: validateBoundedBase64Url(assertion.evidenceSha256, 'providerAssertion.evidenceSha256', {
            minBytes: RECOVERY_SHA256_BYTES,
            maxBytes: RECOVERY_SHA256_BYTES
        }),
        nonce: validateBoundedBase64Url(assertion.nonce, 'providerAssertion.nonce', {
            minBytes: RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES,
            maxBytes: RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES
        }),
        issuedAt: requireString(assertion.issuedAt, 'providerAssertion.issuedAt'),
        expiresAt: requireString(assertion.expiresAt, 'providerAssertion.expiresAt'),
        signature: validateBoundedBase64Url(assertion.signature, 'providerAssertion.signature', {
            minBytes: RECOVERY_ED25519_SIGNATURE_BYTES,
            maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES
        })
    });
}

export function normalizeProviderCheck(providerCheck) {
    assertPlainObject(providerCheck, 'providerCheck');
    return Object.freeze({
        providerCheckId: parseUuidId(providerCheck.providerCheckId, 'providerCheck.providerCheckId'),
        recordId: parseUuidId(providerCheck.recordId, 'providerCheck.recordId'),
        userId: parseBetterAuthId(providerCheck.userId, 'providerCheck.userId'),
        providerId: parseUuidId(providerCheck.providerId, 'providerCheck.providerId'),
        submittedByUserId: providerCheck.submittedByUserId === null
            ? null
            : parseBetterAuthId(providerCheck.submittedByUserId, 'providerCheck.submittedByUserId'),
        checkKind: requireString(providerCheck.checkKind, 'providerCheck.checkKind'),
        checkState: requireString(providerCheck.checkState, 'providerCheck.checkState'),
        quorumK: providerCheck.quorumK === null ? null : requireSafeInteger(providerCheck.quorumK, 'providerCheck.quorumK', 1),
        quorumN: providerCheck.quorumN === null ? null : requireSafeInteger(providerCheck.quorumN, 'providerCheck.quorumN', 1),
        evidenceSha256: validateBase64Url(providerCheck.evidenceSha256, 'providerCheck.evidenceSha256'),
        providerAssertion: normalizeProviderAssertion(providerCheck.providerAssertion),
        createdAt: requireString(providerCheck.createdAt, 'providerCheck.createdAt')
    });
}

export function normalizeMetadata(data, serverProfileId) {
    assertExactObject(data, RECOVERY_METADATA_FIELDS, 'recovery metadata');
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[RecoveryBackupManager] recovery metadata serverProfileId does not match');
    }
    if (data.recoveryProtocol !== E2EE_RECOVERY_PROTOCOL) {
        throw new Error('[RecoveryBackupManager] recovery protocol is not supported');
    }
    return Object.freeze({
        serverProfileId: data.serverProfileId,
        recoveryProtocol: data.recoveryProtocol,
        policy: normalizePolicy(data.policy),
        allowedModes: Object.freeze(requireArray(data.allowedModes, 'allowedModes').map((mode) => requireString(mode, 'allowedModes item'))),
        allowedProviderTrust: Object.freeze(requireArray(data.allowedProviderTrust, 'allowedProviderTrust').map((mode) => requireString(
            mode,
            'allowedProviderTrust item'
        ))),
        allowedSecretKinds: Object.freeze(requireArray(data.allowedSecretKinds, 'allowedSecretKinds').map((kind) => requireString(
            kind,
            'allowedSecretKinds item'
        ))),
        secretPolicies: Object.freeze(requireArray(data.secretPolicies, 'secretPolicies').map(normalizeSecretPolicy)),
        allowedFailurePolicies: Object.freeze(requireArray(data.allowedFailurePolicies, 'allowedFailurePolicies').map((policy) => requireString(
            policy,
            'allowedFailurePolicies item'
        ))),
        failurePolicies: Object.freeze(requireArray(data.failurePolicies, 'failurePolicies').map(normalizeFailurePolicy)),
        thresholdApprovalTtlHoursOptions: Object.freeze(requireArray(
            data.thresholdApprovalTtlHoursOptions,
            'thresholdApprovalTtlHoursOptions'
        ).map((ttlHours) => requireSafeInteger(ttlHours, 'thresholdApprovalTtlHoursOptions item', 1))),
        allowedAuthGates: Object.freeze(requireArray(data.allowedAuthGates, 'allowedAuthGates').map((gate) => requireString(gate, 'allowedAuthGates item'))),
        allowedIdentityKeyModes: Object.freeze(requireArray(data.allowedIdentityKeyModes, 'allowedIdentityKeyModes').map((mode) => requireString(
            mode,
            'allowedIdentityKeyModes item'
        ))),
        allowedRotationAccessBehaviors: Object.freeze(requireArray(data.allowedRotationAccessBehaviors, 'allowedRotationAccessBehaviors').map((mode) => requireString(
            mode,
            'allowedRotationAccessBehaviors item'
        ))),
        providers: Object.freeze(requireArray(data.providers, 'providers').map((provider) => Object.freeze({ ...provider }))),
        records: Object.freeze(requireArray(data.records, 'records').map(normalizeRecord)),
        latestBackup: normalizeBackup(data.latestBackup),
        consentRequirements: Object.freeze(requireArray(
            data.consentRequirements,
            'consentRequirements'
        ).map(normalizeConsentRequirement)),
        thresholdRequests: Object.freeze(requireArray(
            data.thresholdRequests,
            'thresholdRequests'
        ).map(normalizeThresholdRecoveryRequest)),
        rootEscrowStatus: normalizeRootEscrowStatus(data.rootEscrowStatus, data.serverProfileId),
        securityNotices: Object.freeze(requireArray(
            data.securityNotices,
            'securityNotices'
        ).map(normalizeSecurityNotice)),
        historyRestores: Object.freeze(requireArray(data.historyRestores, 'historyRestores').map(normalizeHistoryRestore))
    });
}

function normalizeHistoryRestore(entry) {
    assertExactObject(entry, ['deviceId', 'deviceLabel', 'recordId'], 'history restore');
    return Object.freeze({
        deviceId: parseUuidId(entry.deviceId, 'historyRestores deviceId'),
        deviceLabel: requireString(entry.deviceLabel, 'historyRestores deviceLabel'),
        recordId: parseUuidId(entry.recordId, 'historyRestores recordId')
    });
}

export function normalizeRecoveryHistoryRestoreSettled(data, scope) {
    assertExactObject(data, ['serverProfileId', 'recordId', 'requestingDeviceId', 'historyRestoreState'], 'history restore settlement');
    assertHistoryScope(data, scope, ['serverProfileId', 'recordId', 'requestingDeviceId']);
    if (data.historyRestoreState !== 'settled') throw new Error('[RecoveryBackupManager] history restore was not settled');
    return Object.freeze({ ...data });
}

export function countRecoveryContentItems(backupPlaintext) {
    const contents = requirePlainObject(backupPlaintext.contents, 'backupPlaintext.contents');
    const mlsGroupState = requireArray(contents.mlsGroupState, 'backupPlaintext.contents.mlsGroupState');
    if (mlsGroupState.length !== 0) {
        throw new Error('[RecoveryBackupManager] recovery backups must not contain conversation MLS group state');
    }
    const retainedEncryptedHistory = requireArray(
        contents.retainedEncryptedHistory,
        'backupPlaintext.contents.retainedEncryptedHistory'
    );
    const attachmentKeys = requireArray(contents.attachmentKeys, 'backupPlaintext.contents.attachmentKeys');
    return Object.freeze({
        importedGroupCount: mlsGroupState.length,
        importedHistoryChunkCount: retainedEncryptedHistory.length,
        importedAttachmentKeyCount: attachmentKeys.length
    });
}

export function normalizeRestoreResult(result) {
    assertExactObject(result, RESTORE_RESULT_FIELDS, 'recovery restore result');
    if (!['preserve', 'rotate'].includes(result.identityKeyMode)) throw new Error('Invalid restore identity mode');
    if (result.identityKeyMode === 'preserve' && (result.replacementId !== null || result.revokedDeviceIds.length !== 0 || result.rekeyedRoomIds.length !== 0)) throw new Error('Preserve recovery must not remove devices or rekey rooms');
    return Object.freeze({
        restoredDeviceId: parseUuidId(result.restoredDeviceId, 'restoredDeviceId'),
        recoveryGeneration: requireSafeInteger(result.recoveryGeneration, 'recoveryGeneration', 1),
        importedGroupCount: requireSafeInteger(result.importedGroupCount, 'importedGroupCount', 0),
        importedHistoryChunkCount: requireSafeInteger(
            result.importedHistoryChunkCount,
            'importedHistoryChunkCount',
            0
        ),
        importedAttachmentKeyCount: requireSafeInteger(
            result.importedAttachmentKeyCount,
            'importedAttachmentKeyCount',
            0
        ),
        identityKeyMode: result.identityKeyMode,
        replacementId: result.identityKeyMode === 'preserve' && result.replacementId === null ? null : parseUuidId(result.replacementId, 'replacementId'),
        rekeyedRoomIds: Object.freeze(requireArray(result.rekeyedRoomIds, 'rekeyedRoomIds').map((roomId) => (
            parseUuidId(roomId, 'rekeyedRoomIds[]')
        ))),
        revokedDeviceIds: Object.freeze(requireArray(result.revokedDeviceIds, 'revokedDeviceIds').map((deviceId) => (
            parseUuidId(deviceId, 'revokedDeviceIds[]')
        ))),
        requiresPostRecoveryRekey: result.requiresPostRecoveryRekey === true,
        requiresHistoryReadd: result.requiresHistoryReadd === true
    });
}

export function createBackupNonce() {
    const nonce = new Uint8Array(12);
    crypto.getRandomValues(nonce);
    let binary = '';
    for (const byte of nonce) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createOpaqueCredentialIdentifier(scope) {
    return encodeBase64UrlJson({
        purpose: 'speakeasy-e2ee-recovery-opaque-credential',
        serverProfileId: scope.serverProfileId,
        userId: scope.userId,
        nonce: createBackupNonce()
    });
}


export function normalizeRootEscrowStatus(value, serverProfileId) {
    if (value === null) {
        return null;
    }
    assertExactObject(value, ROOT_ESCROW_STATUS_FIELDS, 'rootEscrowStatus');
    if (value.serverProfileId !== serverProfileId) {
        throw new Error('[RecoveryBackupManager] rootEscrowStatus serverProfileId does not match');
    }
    if (!Number.isSafeInteger(value.rootGeneration) || value.rootGeneration < 1) {
        throw new Error('[RecoveryBackupManager] rootEscrowStatus.rootGeneration must be a positive integer');
    }
    if (typeof value.hasActiveEscrowBlob !== 'boolean') {
        throw new Error('[RecoveryBackupManager] rootEscrowStatus.hasActiveEscrowBlob must be boolean');
    }
    return Object.freeze({ ...value });
}

export function normalizeRecoveryPhraseForComparison(value) {
    return requireString(value, 'recoveryPhrase')
        .normalize('NFKD')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
}

// The canonical envelope the uploading device signs with its identity
// key. Key order here is load-bearing: the server rebuilds the same literal and
// compares JSON bytes, so a reorder breaks signature verification.
export const RECOVERY_BACKUP_UPLOAD_SIGNATURE_FIELDS = Object.freeze([
    'recoveryProtocol',
    'serverProfileId',
    'userId',
    'recordId',
    'recoveryGeneration',
    'recoveryMode',
    'backupNonce',
    'ciphertextSha256',
    'aadSha256'
]);

export const RECOVERY_HISTORY_UPLOAD_SIGNATURE_FIELDS = Object.freeze([
    'recoveryProtocol',
    'serverProfileId',
    'userId',
    'recordId',
    'roomId',
    'rows'
]);

export function buildRecoveryHistoryUploadSignaturePayload({ serverProfileId, userId, recordId, roomId, rows }) {
    return {
        recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
        serverProfileId,
        userId,
        recordId,
        roomId,
        rows: rows.map(({ eventId, ciphertextSha256 }) => ({ eventId, ciphertextSha256 }))
    };
}

export const RECOVERY_HISTORY_PAGE_SIGNATURE_FIELDS = Object.freeze([
    'recoveryProtocol',
    'serverProfileId',
    'userId',
    'recordId',
    'requestingDeviceId',
    'afterEventId',
    'limit'
]);

export function buildRecoveryHistoryPageSignaturePayload({ serverProfileId, userId, recordId, requestingDeviceId, afterEventId, limit }) {
    return {
        recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
        serverProfileId,
        userId,
        recordId,
        requestingDeviceId,
        afterEventId,
        limit
    };
}

export const RECOVERY_HISTORY_SETTLEMENT_SIGNATURE_FIELDS = Object.freeze(['recoveryProtocol', 'serverProfileId', 'userId', 'recordId', 'requestingDeviceId', 'operation']);

export function buildRecoveryHistorySettlementSignaturePayload({ serverProfileId, userId, recordId, requestingDeviceId }) {
    return { recoveryProtocol: E2EE_RECOVERY_PROTOCOL, serverProfileId, userId, recordId, requestingDeviceId, operation: 'settle-recovery-history-restore' };
}

export const RECOVERY_HISTORY_UPLOAD_OUTCOMES = Object.freeze(['stored', 'record-inactive']);
export const RECOVERY_HISTORY_ROW_STATUSES = Object.freeze(['stored', 'exists', 'unavailable', 'quota']);
export const RECOVERY_HISTORY_READ_OUTCOMES = Object.freeze(['ok', 'record-inactive']);

export const RECOVERY_HISTORY_RESTORE_OUTCOMES = Object.freeze(['ok', 'record-inactive', 'partial']);
export const RECOVERY_HISTORY_SKIP_COPY = Object.freeze({
    room_member_removed: 'These messages arrived after you were removed.',
    private_room_membership_required: 'You are no longer a member of this private room.',
    required_room_role_missing: 'You no longer have the role required by this room.',
    rbac_permission_denied: 'You no longer have permission to read this room.',
    room_not_found: 'This room no longer exists.',
    room_disabled: 'This room is disabled.',
    user_profile_not_active: 'Your account is inactive.',
    invalid_forum_room_encryption_mode: 'This room has an invalid encryption setting.',
    invalid_room_conversation_encryption_mode: 'This room has an invalid encryption setting.',
    invalid_voice_room_encryption_mode: 'This room has an invalid encryption setting.'
});

function assertHistoryScope(data, scope, fields) {
    for (const field of fields) {
        if (data[field] !== scope[field]) {
            throw new Error(`[RecoveryBackupManager] history ${field} does not match`);
        }
    }
}

function assertHistoryOutcome(outcome, allowed) {
    if (!allowed.includes(outcome)) {
        throw new Error('[RecoveryBackupManager] history outcome is invalid');
    }
}

export function normalizeRecoveryHistoryUploadResult(data, scope) {
    assertExactObject(data, ['serverProfileId', 'outcome', 'recordId', 'roomId', 'results', 'recordStoredCount'], 'history upload');
    assertHistoryScope(data, scope, ['serverProfileId', 'recordId', 'roomId']);
    assertHistoryOutcome(data.outcome, RECOVERY_HISTORY_UPLOAD_OUTCOMES);
    requireSafeInteger(data.recordStoredCount, 'recordStoredCount');
    const results = requireArray(data.results, 'results').map((result, index) => {
        assertExactObject(result, ['eventId', 'status'], 'history upload result');
        requireSafeInteger(result.eventId, 'eventId', 1);
        if (result.eventId !== scope.eventIds[index] || !RECOVERY_HISTORY_ROW_STATUSES.includes(result.status)) {
            throw new Error('[RecoveryBackupManager] history upload result is invalid');
        }
        return Object.freeze({ ...result });
    });
    if (data.outcome === 'record-inactive' ? results.length !== 0 || data.recordStoredCount !== 0 : results.length !== scope.eventIds.length) {
        throw new Error('[RecoveryBackupManager] history upload results are invalid');
    }
    return Object.freeze({ ...data, results: Object.freeze(results) });
}

export function normalizeRecoveryHistoryCoverage(data, scope) {
    assertExactObject(data, ['serverProfileId', 'outcome', 'recordId', 'roomId', 'storedEventIds', 'unavailableEventIds', 'recordStoredCount'], 'history coverage');
    assertHistoryScope(data, scope, ['serverProfileId', 'recordId', 'roomId']);
    assertHistoryOutcome(data.outcome, RECOVERY_HISTORY_READ_OUTCOMES);
    requireSafeInteger(data.recordStoredCount, 'recordStoredCount');
    const storedEventIds = requireArray(data.storedEventIds, 'storedEventIds').map((id) => requireSafeInteger(id, 'eventId', 1));
    const unavailableEventIds = requireArray(data.unavailableEventIds, 'unavailableEventIds').map((id) => requireSafeInteger(id, 'eventId', 1));
    if (data.outcome === 'record-inactive' && (storedEventIds.length || unavailableEventIds.length || data.recordStoredCount !== 0)) {
        throw new Error('[RecoveryBackupManager] inactive history coverage is invalid');
    }
    return Object.freeze({ ...data, storedEventIds: Object.freeze(storedEventIds), unavailableEventIds: Object.freeze(unavailableEventIds) });
}

export function normalizeRecoveryHistoryPage(data, scope) {
    assertExactObject(data, ['serverProfileId', 'outcome', 'recordId', 'records', 'skippedRooms', 'nextAfterEventId'], 'history page');
    assertHistoryScope(data, scope, ['serverProfileId', 'recordId']);
    assertHistoryOutcome(data.outcome, RECOVERY_HISTORY_RESTORE_OUTCOMES);
    const keys = new Set();
    const skippedRooms = requireArray(data.skippedRooms, 'skippedRooms').map(entry => {
        assertExactObject(entry, ['roomId', 'roomName', 'reason', 'count'], 'skipped room');
        parseUuidId(entry.roomId);
        if (entry.roomName !== null) requireString(entry.roomName, 'roomName');
        if (!Object.hasOwn(RECOVERY_HISTORY_SKIP_COPY, entry.reason)) throw new Error('Invalid recovery history skip reason');
        requireSafeInteger(entry.count, 'skip count', 1);
        const key = `${entry.roomId}:${entry.reason}`;
        if (keys.has(key)) throw new Error('Duplicate recovery history skip');
        keys.add(key);
        return Object.freeze({ ...entry });
    });
    if ((data.outcome === 'partial') !== (skippedRooms.length > 0)) throw new Error('Invalid partial recovery history outcome');
    let previous = 0;
    const records = requireArray(data.records, 'records').map((record) => {
        assertExactObject(record, ['eventId', 'roomId', 'nonce', 'ciphertext', 'ciphertextSha256'], 'history row');
        requireSafeInteger(record.eventId, 'eventId', 1);
        if (record.eventId <= previous) throw new Error('[RecoveryBackupManager] history rows are not ascending');
        previous = record.eventId;
        parseUuidId(record.roomId);
        validateBoundedBase64Url(record.nonce, 'nonce', { minBytes: RECOVERY_HISTORY_NONCE_BYTES, maxBytes: RECOVERY_HISTORY_NONCE_BYTES });
        validateBoundedBase64Url(record.ciphertext, 'ciphertext', { minBytes: 17, maxBytes: RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES });
        validateBoundedBase64Url(record.ciphertextSha256, 'ciphertextSha256', { minBytes: RECOVERY_SHA256_BYTES, maxBytes: RECOVERY_SHA256_BYTES });
        return Object.freeze({ ...record });
    });
    if (data.nextAfterEventId !== null) requireSafeInteger(data.nextAfterEventId, 'nextAfterEventId', 1);
    if (data.outcome === 'record-inactive' && (records.length || data.nextAfterEventId !== null)) {
        throw new Error('[RecoveryBackupManager] inactive history page is invalid');
    }
    return Object.freeze({ ...data, skippedRooms: Object.freeze(skippedRooms), records: Object.freeze(records) });
}

export function encodeBase64UrlJson(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        const slice = bytes.subarray(offset, offset + 0x8000);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
import {
    RECOVERY_BACKUP_NONCE_BYTES,
    RECOVERY_ED25519_SIGNATURE_BYTES,
    RECOVERY_HISTORY_NONCE_BYTES,
    RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES,
    RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
    RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES,
    RECOVERY_SHA256_BYTES
} from '../../shared/e2eeRecoveryBinaryContract.mjs';

import crypto from 'crypto';
import { readDatabaseBoolean } from '../databaseBoolean.js';
import { isoTimestamp } from '../serverDateTime.js';
import { E2EE_RECOVERY_PROTOCOL, encodeBase64Url } from './contracts.js';

export function mapProvider(row) {
  const identityPublicKey = row.identity_public_key ? encodeBase64Url(row.identity_public_key) : null;
  return {
    providerId: String(row.provider_id),
    providerSlug: String(row.provider_slug),
    providerKind: String(row.provider_kind),
    displayName: String(row.display_name),
    identityPublicKey,
    keyFingerprint: identityPublicKey === null
      ? null
      : encodeBase64Url(crypto.createHash('sha256').update(row.identity_public_key).digest()),
    endpointUrl: row.endpoint_url === null ? null : String(row.endpoint_url),
    isEnabled: readDatabaseBoolean(row.is_enabled),
    healthState: String(row.health_state),
    updatedAt: isoTimestamp(row.updated_at, 'recoveryProvider.updatedAt')
  };
}

export function policyRowToPublicPolicy(row, source) {
  return {
    source,
    defaultMode: String(row.default_mode),
    defaultProviderId: row.default_provider_id === null ? null : String(row.default_provider_id),
    defaultProviderTrust: String(row.default_provider_trust),
    defaultSecretKind: String(row.default_secret_kind),
    defaultFailurePolicy: String(row.default_failure_policy),
    defaultAuthGate: String(row.default_auth_gate),
    defaultIdentityKeyMode: String(row.default_identity_key_mode),
    defaultRotationAccessBehavior: String(row.default_rotation_access_behavior),
    maxBackupBytes: Number(row.max_backup_bytes),
    maxRetainedGenerations: Number(row.max_retained_generations),
    threshold: {
      k: row.threshold_k === undefined || row.threshold_k === null ? null : Number(row.threshold_k),
      n: row.threshold_n === undefined || row.threshold_n === null ? null : Number(row.threshold_n)
    },
    defaultThresholdApprovalTtlHours: Number(row.default_threshold_approval_ttl_hours),
    updatedAt: isoTimestamp(row.updated_at, 'recoveryPolicy.updatedAt')
  };
}

export function mapOpaqueRecord(row) {
  return {
    recordId: String(row.record_id),
    serverProfileId: String(row.server_profile_id),
    recoveryMode: String(row.recovery_mode),
    providerId: row.provider_id === null ? null : String(row.provider_id),
    providerTrust: String(row.provider_trust),
    secretKind: String(row.secret_kind),
    failurePolicy: String(row.failure_policy),
    authGate: String(row.auth_gate),
    identityKeyMode: String(row.identity_key_mode),
    rotationAccessBehavior: String(row.rotation_access_behavior),
    backupQuotaBytes: Number(row.backup_quota_bytes),
    opaqueCredentialIdentifier: encodeBase64Url(row.opaque_credential_identifier),
    state: String(row.state),
    createdAt: isoTimestamp(row.created_at, 'recoveryOpaqueRecord.createdAt'),
    updatedAt: isoTimestamp(row.updated_at, 'recoveryOpaqueRecord.updatedAt')
  };
}

export function mapAdminOpaqueRecord(row) {
  return {
    ...mapOpaqueRecord(row),
    userId: String(row.user_id)
  };
}

export function mapBackupMetadata(row) {
  return {
    recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
    serverProfileId: String(row.server_profile_id),
    backupId: String(row.backup_id),
    recordId: String(row.record_id),
    recoveryGeneration: Number(row.recovery_generation),
    recoveryMode: String(row.recovery_mode),
    ciphertextSizeBytes: Number(row.ciphertext_size_bytes),
    ciphertextSha256: encodeBase64Url(row.ciphertext_sha256),
    backupNonce: encodeBase64Url(row.backup_nonce),
    aadSha256: encodeBase64Url(row.aad_sha256),
    signedByDeviceId: String(row.signed_by_device_id),
    backupSignature: encodeBase64Url(row.backup_signature),
    retentionState: String(row.retention_state),
    createdAt: isoTimestamp(row.created_at, 'recoveryBackupGeneration.createdAt'),
    compactedAt: row.compacted_at === null ? null : isoTimestamp(row.compacted_at, 'recoveryBackupGeneration.compactedAt')
  };
}

export function mapConsentRequirement(row) {
  return {
    consentId: String(row.consent_id),
    recordId: String(row.record_id),
    consentKind: String(row.consent_kind),
    oldValue: String(row.old_value),
    newValue: String(row.new_value),
    consentState: String(row.consent_state),
    createdAt: isoTimestamp(row.created_at, 'recoveryConsent.createdAt'),
    decidedAt: row.decided_at === null ? null : isoTimestamp(row.decided_at, 'recoveryConsent.decidedAt')
  };
}

export function mapProviderCheck(row) {
  const providerAssertion = row.assertion_version === null || row.assertion_version === undefined
    ? null
    : {
        assertionVersion: String(row.assertion_version),
        providerId: String(row.provider_id),
        providerKind: String(row.provider_kind),
        checkKind: String(row.check_kind),
        serverProfileId: String(row.server_profile_id),
        userId: String(row.user_id),
        recordId: String(row.record_id),
        recoveryGeneration: row.recovery_generation === null || row.recovery_generation === undefined
          ? null
          : Number(row.recovery_generation),
        decision: String(row.check_state),
        quorumK: row.quorum_k === null ? null : Number(row.quorum_k),
        quorumN: row.quorum_n === null ? null : Number(row.quorum_n),
        evidenceSha256: encodeBase64Url(row.evidence_sha256),
        nonce: encodeBase64Url(row.assertion_nonce),
        issuedAt: isoTimestamp(row.assertion_issued_at, 'recoveryProviderCheck.assertionIssuedAt'),
        expiresAt: isoTimestamp(row.assertion_expires_at, 'recoveryProviderCheck.assertionExpiresAt'),
        signature: encodeBase64Url(row.assertion_signature)
      };
  return {
    providerCheckId: String(row.provider_check_id),
    recordId: String(row.record_id),
    userId: String(row.user_id),
    providerId: String(row.provider_id),
    submittedByUserId: row.submitted_by_user_id === null ? null : String(row.submitted_by_user_id),
    checkKind: String(row.check_kind),
    checkState: String(row.check_state),
    quorumK: row.quorum_k === null ? null : Number(row.quorum_k),
    quorumN: row.quorum_n === null ? null : Number(row.quorum_n),
    evidenceSha256: encodeBase64Url(row.evidence_sha256),
    providerAssertion,
    createdAt: isoTimestamp(row.created_at, 'recoveryProviderCheck.createdAt')
  };
}

export function mapThresholdRecoveryRequest(row) {
  return {
    requestId: String(row.request_id),
    recordId: String(row.record_id),
    userId: String(row.user_id),
    serverProfileId: String(row.server_profile_id),
    recoveryGeneration: Number(row.recovery_generation),
    requestedApprovalTtlHours: Number(row.requested_approval_ttl_hours),
    requestState: String(row.request_state),
    createdAt: isoTimestamp(row.created_at, 'thresholdRecoveryRequest.createdAt'),
    expiresAt: isoTimestamp(row.expires_at, 'thresholdRecoveryRequest.expiresAt'),
    consumedAt: row.consumed_at === null ? null : isoTimestamp(row.consumed_at, 'thresholdRecoveryRequest.consumedAt')
  };
}

export function mapThresholdRecoveryApproval(row) {
  return {
    approvalId: String(row.approval_id),
    requestId: String(row.request_id),
    recordId: String(row.record_id),
    userId: String(row.user_id),
    approvedByUserId: String(row.approved_by_user_id),
    approvalState: String(row.approval_state),
    createdAt: isoTimestamp(row.created_at, 'thresholdRecoveryApproval.createdAt'),
    expiresAt: isoTimestamp(row.expires_at, 'thresholdRecoveryApproval.expiresAt'),
    consumedAt: row.consumed_at === null ? null : isoTimestamp(row.consumed_at, 'thresholdRecoveryApproval.consumedAt'),
    revokedAt: row.revoked_at === null ? null : isoTimestamp(row.revoked_at, 'thresholdRecoveryApproval.revokedAt')
  };
}

export function mapSecurityNotice(row) {
  return {
    noticeId: String(row.notice_id),
    recordId: row.record_id === null ? null : String(row.record_id),
    noticeKind: String(row.notice_kind),
    visibleNotice: String(row.visible_notice),
    encryptedNoticeRef: String(row.encrypted_notice_ref),
    createdAt: isoTimestamp(row.created_at, 'recoverySecurityNotice.createdAt')
  };
}

export const RECOVERY_PROVIDER_ASSERTION_VERSION = 'speakeasy-recovery-provider-assertion-v1';

export const RECOVERY_PROVIDER_ASSERTION_MAX_TTL_MS = 5 * 60 * 1000;

export const RECOVERY_PROVIDER_ASSERTION_SIGNED_FIELDS = Object.freeze([
  'assertionVersion',
  'providerId',
  'providerKind',
  'checkKind',
  'serverProfileId',
  'userId',
  'recordId',
  'recoveryGeneration',
  'decision',
  'quorumK',
  'quorumN',
  'evidenceSha256',
  'nonce',
  'issuedAt',
  'expiresAt'
]);

export const RECOVERY_PROVIDER_ASSERTION_FIELDS = Object.freeze([
  ...RECOVERY_PROVIDER_ASSERTION_SIGNED_FIELDS,
  'signature'
]);

export const RECOVERY_PROVIDER_EXTERNAL_ASSERTION_DECISIONS = Object.freeze(['approved', 'rejected']);

export function stableRecoveryProviderAssertionPayload(assertion) {
  return JSON.stringify({
    assertionVersion: assertion.assertionVersion,
    providerId: assertion.providerId,
    providerKind: assertion.providerKind,
    checkKind: assertion.checkKind,
    serverProfileId: assertion.serverProfileId,
    userId: assertion.userId,
    recordId: assertion.recordId,
    recoveryGeneration: assertion.recoveryGeneration,
    decision: assertion.decision,
    quorumK: assertion.quorumK,
    quorumN: assertion.quorumN,
    evidenceSha256: assertion.evidenceSha256,
    nonce: assertion.nonce,
    issuedAt: assertion.issuedAt,
    expiresAt: assertion.expiresAt
  });
}

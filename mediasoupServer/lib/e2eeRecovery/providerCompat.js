import { createCodedError } from '../e2eeDeviceCredentialDb.js';
import crypto from 'crypto';
import {
  ACTIVE_RECOVERY_MODES,
  OFFERED_RECOVERY_MODES,
  AUTH_GATES,
  FAILURE_POLICIES,
  IDENTITY_KEY_MODES,
  PROVIDER_TRUST_MODES,
  RECOVERY_MODES,
  RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
  recoveryModeForProviderKind,
  ROTATION_ACCESS_BEHAVIORS,
  SECRET_KINDS,
  requireEnum,
  requireNullableUuid,
  requireSafeInteger
} from './contracts.js';
import { getEffectivePolicy } from './policyReferenceData.js';

export async function ensureBuiltInRecoveryProviders(trx) {
  const providers = [
    {
      provider_slug: 'speakeasy-threshold',
      provider_kind: 'threshold_coordinator',
      display_name: 'Speakeasy Threshold Coordinator',
      endpoint_url: null,
      health_state: 'unknown'
    },
    {
      provider_slug: 'speakeasy-enclave',
      provider_kind: 'hardware_enclave',
      display_name: 'Speakeasy Enclave Gate',
      endpoint_url: null,
      health_state: 'unknown'
    },
    {
      provider_slug: 'speakeasy-external-helper',
      provider_kind: 'official_helper',
      display_name: 'Speakeasy External Helper',
      endpoint_url: null,
      health_state: 'unknown'
    }
  ];
  for (const provider of providers) {
    await trx
      .insertInto('e2ee_recovery_providers')
      .values({
        ...provider,
        is_enabled: true
      })
      .onConflict((oc) => oc.column('provider_slug').doNothing())
      .execute();
  }
}

export async function assertAllowedChoice(trx, tableName, columnName, value, fieldName) {
  const row = await trx
    .selectFrom(tableName)
    .select(columnName)
    .where(columnName, '=', value)
    .where('is_enabled', '=', true)
    .executeTakeFirst();
  if (!row) {
    throw new Error(`${fieldName} is not allowed by recovery policy`);
  }
}

export async function requireProviderCompatibleWithMode(trx, choices, policy = null, options = {}) {
  const requireEnrolledIdentityKey = options.requireEnrolledIdentityKey !== false;
  if (choices.recoveryMode === 'software_only') {
    if (choices.providerId !== null) {
      throw new Error('software-only recovery must not use a provider');
    }
    return null;
  }
  const provider = await trx
    .selectFrom('e2ee_recovery_providers')
    .select([
      'provider_id',
      'provider_kind',
      'identity_public_key',
      'key_fingerprint_sha256',
      'endpoint_url',
      'health_state'
    ])
    .where('provider_id', '=', choices.providerId)
    .where('is_enabled', '=', true)
    .executeTakeFirst();
  if (!provider) {
    throw new Error('providerId is not allowed by recovery policy');
  }
  const hasEnrolledIdentityKey = Boolean(provider.identity_public_key && provider.key_fingerprint_sha256);
  if (!hasEnrolledIdentityKey && requireEnrolledIdentityKey) {
    throw new Error('recovery provider has no enrolled identity key');
  }
  if (recoveryModeForProviderKind(String(provider.provider_kind)) !== choices.recoveryMode) {
    throw new Error(`recovery provider kind does not serve ${choices.recoveryMode.replace(/_/g, ' ')} recovery`);
  }
  if (choices.recoveryMode === 'threshold') {
    const threshold = policy?.threshold || {};
    const k = Number(threshold.k);
    const n = Number(threshold.n);
    if (!Number.isSafeInteger(k) || !Number.isSafeInteger(n) || k < 1 || n < k) {
      throw new Error('threshold recovery requires a valid k-of-n policy');
    }
  }
  if (hasEnrolledIdentityKey && !providerKeyFingerprintMatchesIdentityKey(provider)) {
    throw new Error('recovery provider identity key does not match the pinned provider key');
  }
  if (provider.health_state === 'unavailable') {
    throw new Error('recovery provider is unavailable');
  }
  return {
    providerId: String(provider.provider_id),
    keyFingerprintSha256: hasEnrolledIdentityKey ? Buffer.from(provider.key_fingerprint_sha256) : null
  };
}

export function providerKeyFingerprintMatchesIdentityKey(provider) {
  if (!provider.identity_public_key || !provider.key_fingerprint_sha256) {
    return false;
  }
  const fingerprint = Buffer.from(provider.key_fingerprint_sha256);
  if (fingerprint.length !== 32) {
    return false;
  }
  const expected = crypto.createHash('sha256').update(Buffer.from(provider.identity_public_key)).digest();
  return fingerprint.equals(expected);
}

export async function requireRecordProviderKeyPinIntact(trx, record) {
  if (record.provider_id === null) {
    throw new Error('provider-backed recovery record has no recovery provider');
  }
  if (!record.provider_key_fingerprint_sha256) {
    throw new Error('recovery record has no pinned provider key');
  }
  const provider = await trx
    .selectFrom('e2ee_recovery_providers')
    .select(['provider_id', 'identity_public_key', 'key_fingerprint_sha256'])
    .where('provider_id', '=', record.provider_id)
    .where('is_enabled', '=', true)
    .executeTakeFirst();
  if (!provider) {
    throw new Error('recovery provider was not found');
  }
  if (!providerKeyFingerprintMatchesIdentityKey(provider)) {
    throw new Error('recovery provider identity key does not match the pinned provider key');
  }
  if (!Buffer.from(record.provider_key_fingerprint_sha256).equals(Buffer.from(provider.key_fingerprint_sha256))) {
    throw new Error('recovery provider identity key does not match the pinned provider key');
  }
}

export async function resolvePinnedProviderKeyFingerprint(trx, providerId) {
  if (providerId === null) {
    return null;
  }
  const provider = await trx
    .selectFrom('e2ee_recovery_providers')
    .select(['provider_id', 'identity_public_key', 'key_fingerprint_sha256'])
    .where('provider_id', '=', providerId)
    .where('is_enabled', '=', true)
    .executeTakeFirst();
  if (!provider) {
    throw new Error('providerId is not allowed by recovery policy');
  }
  if (!providerKeyFingerprintMatchesIdentityKey(provider)) {
    throw new Error('recovery provider identity key does not match the pinned provider key');
  }
  return Buffer.from(provider.key_fingerprint_sha256);
}

export function requireOfferedRecoveryMode(recoveryMode) {
  if (!OFFERED_RECOVERY_MODES.has(recoveryMode)) {
    throw createCodedError('E2EE_RECOVERY_MODE_NOT_OFFERED', `This server does not offer ${recoveryMode.replace(/_/g, ' ')} recovery for new setups.`);
  }
}

export function normalizeRecoveryChoices(data) {
  const choices = {
    recoveryMode: requireEnum(data.recoveryMode, ACTIVE_RECOVERY_MODES, 'recoveryMode'),
    providerId: requireNullableUuid(data.providerId, 'providerId'),
    providerTrust: requireEnum(data.providerTrust, PROVIDER_TRUST_MODES, 'providerTrust'),
    secretKind: requireEnum(data.secretKind, SECRET_KINDS, 'secretKind'),
    failurePolicy: requireEnum(data.failurePolicy, FAILURE_POLICIES, 'failurePolicy'),
    authGate: requireEnum(data.authGate, AUTH_GATES, 'authGate'),
    identityKeyMode: requireEnum(data.identityKeyMode, IDENTITY_KEY_MODES, 'identityKeyMode'),
    rotationAccessBehavior: requireEnum(
      data.rotationAccessBehavior,
      ROTATION_ACCESS_BEHAVIORS,
      'rotationAccessBehavior'
    ),
    backupQuotaBytes: requireSafeInteger(data.backupQuotaBytes, 'backupQuotaBytes', {
      min: 1,
      max: RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
    })
  };
  requireOfferedRecoveryMode(choices.recoveryMode);
  if (
    (choices.recoveryMode === 'software_only' && choices.providerId !== null) ||
    (choices.recoveryMode !== 'software_only' && choices.providerId === null)
  ) {
    throw new Error('providerId must match recoveryMode');
  }
  return choices;
}

export async function assertRecoveryChoicesAllowed(trx, choices, userId) {
  const policy = await getEffectivePolicy(trx, userId);
  if (policy.defaultMode === 'disabled') {
    throw new Error('E2EE recovery is disabled by policy');
  }
  await assertAllowedChoice(trx, 'e2ee_recovery_allowed_modes', 'mode', choices.recoveryMode, 'recoveryMode');
  await assertAllowedChoice(
    trx,
    'e2ee_recovery_allowed_provider_trust',
    'provider_trust',
    choices.providerTrust,
    'providerTrust'
  );
  await assertAllowedChoice(
    trx,
    'e2ee_recovery_allowed_secret_kinds',
    'secret_kind',
    choices.secretKind,
    'secretKind'
  );
  await assertAllowedChoice(
    trx,
    'e2ee_recovery_allowed_failure_policies',
    'failure_policy',
    choices.failurePolicy,
    'failurePolicy'
  );
  await assertAllowedChoice(trx, 'e2ee_recovery_allowed_auth_gates', 'auth_gate', choices.authGate, 'authGate');
  await assertAllowedChoice(
    trx,
    'e2ee_recovery_allowed_identity_key_modes',
    'identity_key_mode',
    choices.identityKeyMode,
    'identityKeyMode'
  );
  await assertAllowedChoice(
    trx,
    'e2ee_recovery_allowed_rotation_access',
    'rotation_access_behavior',
    choices.rotationAccessBehavior,
    'rotationAccessBehavior'
  );
  if (!RECOVERY_MODES.has(policy.defaultMode)) {
    throw new Error('effective recovery policy mode is invalid');
  }
  if (choices.backupQuotaBytes > policy.maxBackupBytes) {
    throw new Error('backupQuotaBytes exceeds the recovery policy maximum');
  }
  await requireProviderCompatibleWithMode(trx, choices, policy);
}

import { createCodedError } from '../e2eeDeviceCredentialDb.js';
import { db } from '../kyselyDb.js';
import { getServerProfileIdInTransaction } from '../e2eeServerProfileDb.js';
import { recoveryProviderService } from '../e2eeRecoveryProviderService.js';
import { isoTimestamp } from '../serverDateTime.js';
import {
  assertRecoveryPersistenceReady,
  assertExactObject,
  requireEnum,
  requireUuid,
  requireNullableUuid,
  requireSafeInteger,
  requireArray,
  UPDATE_RECOVERY_ADMIN_POLICY_FIELDS,
  RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
  SECRET_KINDS,
  SECRET_FORMATS,
  RECOVERY_MODES,
  OFFERED_RECOVERY_MODES,
  PROVIDER_TRUST_MODES,
  FAILURE_POLICIES,
  AUTH_GATES,
  IDENTITY_KEY_MODES,
  ROTATION_ACCESS_BEHAVIORS
} from './contracts.js';
import {
  policyRowToPublicPolicy,
  mapProvider,
  mapAdminOpaqueRecord,
  mapProviderCheck,
  mapThresholdRecoveryRequest,
  mapThresholdRecoveryApproval,
  mapConsentRequirement
} from './mappers.js';
import {
  selectAllowedValues,
  selectSecretPolicies,
  selectFailurePolicies,
  selectThresholdApprovalTtlHoursOptions
} from './policyReferenceData.js';
import { ensureBuiltInRecoveryProviders, requireProviderCompatibleWithMode } from './providerCompat.js';

function normalizeAllowedSecretPolicy(policy) {
  assertExactObject(policy, ['secretKind', 'secretFormat', 'minLength', 'maxLength'], 'allowedSecretPolicy');
  const secretKind = requireEnum(policy.secretKind, SECRET_KINDS, 'secretKind');
  const secretFormat = requireEnum(policy.secretFormat, SECRET_FORMATS, 'secretFormat');
  const minLength = requireSafeInteger(policy.minLength, 'minLength', { min: 1 });
  const maxLength = requireSafeInteger(policy.maxLength, 'maxLength', { min: minLength });
  if (secretKind === 'pin' && (secretFormat !== 'digits' || minLength !== 8 || maxLength !== 64)) {
    throw new Error('pin recovery secret policy must be digits with length 8-64');
  }
  if (secretKind === 'passphrase' && secretFormat !== 'text') {
    throw new Error('passphrase recovery secret policy must use text format');
  }
  return { secretKind, secretFormat, minLength, maxLength };
}

     async function readRecoveryAdminState(trx) {
  const serverProfileId = await getServerProfileIdInTransaction(trx);
  const defaults = await trx
    .selectFrom('e2ee_recovery_policy_defaults')
    .selectAll()
    .where('singleton_id', '=', true)
    .executeTakeFirstOrThrow();
  const providers = await trx
    .selectFrom('e2ee_recovery_providers')
    .selectAll()
    .orderBy('provider_slug', 'asc')
    .execute();
  const records = await trx
    .selectFrom('e2ee_recovery_opaque_records')
    .selectAll()
    .where('server_profile_id', '=', serverProfileId)
    .where('state', '=', 'active')
    .orderBy('updated_at', 'desc')
    .limit(100)
    .execute();
  const checks = await trx
    .selectFrom('e2ee_recovery_provider_checks as check')
    .innerJoin('e2ee_recovery_providers as provider', 'provider.provider_id', 'check.provider_id')
    .selectAll('check')
    .select(['provider.provider_kind'])
    .where('check.server_profile_id', '=', serverProfileId)
    .orderBy('check.created_at', 'desc')
    .limit(100)
    .execute();
  const approvals = await trx
    .selectFrom('e2ee_recovery_admin_approvals')
    .selectAll()
    .where('server_profile_id', '=', serverProfileId)
    .orderBy('created_at', 'desc')
    .limit(100)
    .execute();
  const thresholdRequests = await trx
    .selectFrom('e2ee_recovery_threshold_requests')
    .selectAll()
    .where('server_profile_id', '=', serverProfileId)
    .orderBy('created_at', 'desc')
    .limit(100)
    .execute();
  const thresholdApprovals = await trx
    .selectFrom('e2ee_recovery_threshold_approvals')
    .selectAll()
    .where('server_profile_id', '=', serverProfileId)
    .orderBy('created_at', 'desc')
    .limit(100)
    .execute();
  const consents = await trx
    .selectFrom('e2ee_recovery_consents as consent')
    .innerJoin('e2ee_recovery_opaque_records as record', 'record.record_id', 'consent.record_id')
    .selectAll('consent')
    .where('record.server_profile_id', '=', serverProfileId)
    .where('consent.consent_state', '=', 'pending')
    .orderBy('consent.created_at', 'desc')
    .limit(100)
    .execute();
  return {
    serverProfileId,
    policy: policyRowToPublicPolicy(defaults, 'server_default'),
    allowedModes: await selectAllowedValues(trx, 'e2ee_recovery_allowed_modes', 'mode'),
    allowedProviderTrust: await selectAllowedValues(trx, 'e2ee_recovery_allowed_provider_trust', 'provider_trust'),
    allowedSecretKinds: await selectAllowedValues(trx, 'e2ee_recovery_allowed_secret_kinds', 'secret_kind'),
    secretPolicies: await selectSecretPolicies(trx),
    allowedFailurePolicies: await selectAllowedValues(trx, 'e2ee_recovery_allowed_failure_policies', 'failure_policy'),
    failurePolicies: await selectFailurePolicies(trx),
    thresholdApprovalTtlHoursOptions: await selectThresholdApprovalTtlHoursOptions(trx),
    providers: providers.map(mapProvider),
    records: records.map(mapAdminOpaqueRecord),
    providerChecks: checks.map(mapProviderCheck),
    adminApprovals: approvals.map((approval) => ({
      approvalId: String(approval.approval_id),
      recordId: String(approval.record_id),
      userId: String(approval.user_id),
      approvedByUserId: approval.approved_by_user_id === null ? null : String(approval.approved_by_user_id),
      approvalState: String(approval.approval_state),
      createdAt: isoTimestamp(approval.created_at, 'thresholdRecoveryApproval.createdAt'),
      revokedAt: approval.revoked_at === null ? null : isoTimestamp(approval.revoked_at, 'thresholdRecoveryApproval.revokedAt')
    })),
    thresholdRequests: thresholdRequests.map(mapThresholdRecoveryRequest),
    thresholdApprovals: thresholdApprovals.map(mapThresholdRecoveryApproval),
    consentRequirements: consents.map(mapConsentRequirement)
  };
}

export async function getRecoveryAdminState() {
  assertRecoveryPersistenceReady();
  return await db().transaction().execute(async (trx) => {
    await ensureBuiltInRecoveryProviders(trx);
    return await readRecoveryAdminState(trx);
  });
}

export async function updateRecoveryAdminPolicy({ data }) {
  assertRecoveryPersistenceReady();
  assertExactObject(data, UPDATE_RECOVERY_ADMIN_POLICY_FIELDS, 'recovery admin policy update');
  const defaultMode = requireEnum(data.defaultMode, RECOVERY_MODES, 'defaultMode');
  const defaultProviderId = requireNullableUuid(data.defaultProviderId, 'defaultProviderId');
  const defaultProviderTrust = requireEnum(data.defaultProviderTrust, PROVIDER_TRUST_MODES, 'defaultProviderTrust');
  const defaultSecretKind = requireEnum(data.defaultSecretKind, SECRET_KINDS, 'defaultSecretKind');
  const defaultFailurePolicy = requireEnum(data.defaultFailurePolicy, FAILURE_POLICIES, 'defaultFailurePolicy');
  const defaultAuthGate = requireEnum(data.defaultAuthGate, AUTH_GATES, 'defaultAuthGate');
  const defaultIdentityKeyMode = requireEnum(data.defaultIdentityKeyMode, IDENTITY_KEY_MODES, 'defaultIdentityKeyMode');
  const defaultRotationAccessBehavior = requireEnum(
    data.defaultRotationAccessBehavior,
    ROTATION_ACCESS_BEHAVIORS,
    'defaultRotationAccessBehavior'
  );
  const maxBackupBytes = requireSafeInteger(data.maxBackupBytes, 'maxBackupBytes', {
    min: 1,
    max: RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
  });
  const maxRetainedGenerations = requireSafeInteger(data.maxRetainedGenerations, 'maxRetainedGenerations', { min: 1 });
  const thresholdK = data.thresholdK === null ? null : requireSafeInteger(data.thresholdK, 'thresholdK', { min: 1 });
  const thresholdN = data.thresholdN === null ? null : requireSafeInteger(data.thresholdN, 'thresholdN', { min: 1 });
  const allowedFailurePolicies = requireArray(data.allowedFailurePolicies, 'allowedFailurePolicies')
    .map((policy) => requireEnum(policy, FAILURE_POLICIES, 'allowedFailurePolicies item'));
  const thresholdApprovalTtlHoursOptions = requireArray(
    data.thresholdApprovalTtlHoursOptions,
    'thresholdApprovalTtlHoursOptions'
  ).map((ttlHours) => requireSafeInteger(ttlHours, 'thresholdApprovalTtlHoursOptions item', { min: 1, max: 168 }));
  const defaultThresholdApprovalTtlHours = requireSafeInteger(
    data.defaultThresholdApprovalTtlHours,
    'defaultThresholdApprovalTtlHours',
    { min: 1, max: 168 }
  );
  const allowedModes = requireArray(data.allowedModes, 'allowedModes').map((mode) => requireEnum(mode, RECOVERY_MODES, 'allowedModes item'));
  for (const mode of [defaultMode, ...allowedModes]) {
    if (mode !== 'disabled' && !OFFERED_RECOVERY_MODES.has(mode)) {
      throw createCodedError('E2EE_RECOVERY_MODE_NOT_OFFERED', `This server does not offer ${mode.replace(/_/g, ' ')} recovery for new setups.`);
    }
  }
  const allowedSecretPolicies = requireArray(data.allowedSecretPolicies, 'allowedSecretPolicies')
    .map(normalizeAllowedSecretPolicy);
  const allowedSecretKinds = allowedSecretPolicies.map((policy) => policy.secretKind);
  if (
    (defaultMode === 'disabled' || defaultMode === 'software_only') !== (defaultProviderId === null)
  ) {
    throw new Error('defaultProviderId must match defaultMode');
  }
  if (defaultMode === 'threshold') {
    if (thresholdK === null || thresholdN === null || thresholdN < thresholdK) {
      throw new Error('threshold defaults must be valid k-of-n values for threshold recovery');
    }
  } else if (thresholdK !== null || thresholdN !== null) {
    throw new Error('threshold defaults must be null unless defaultMode is threshold');
  }
  if (defaultMode !== 'disabled' && !allowedModes.includes(defaultMode)) {
    throw new Error('defaultMode must be included in allowedModes');
  }
  if (!allowedSecretKinds.includes(defaultSecretKind)) {
    throw new Error('defaultSecretKind must be included in allowedSecretPolicies');
  }
  if (!allowedFailurePolicies.includes(defaultFailurePolicy)) {
    throw new Error('defaultFailurePolicy must be included in allowedFailurePolicies');
  }
  if (!thresholdApprovalTtlHoursOptions.includes(defaultThresholdApprovalTtlHours)) {
    throw new Error('defaultThresholdApprovalTtlHours must be included in thresholdApprovalTtlHoursOptions');
  }

  return await db().transaction().execute(async (trx) => {
    await ensureBuiltInRecoveryProviders(trx);
    if (defaultProviderId !== null) {
      await requireProviderCompatibleWithMode(trx, {
        recoveryMode: defaultMode,
        providerId: defaultProviderId,
        providerTrust: defaultProviderTrust
      }, {
        threshold: {
          k: thresholdK,
          n: thresholdN
        }
      });
    }
    for (const mode of RECOVERY_MODES) {
      await trx
        .updateTable('e2ee_recovery_allowed_modes')
        .set({ is_enabled: allowedModes.includes(mode) })
        .where('mode', '=', mode)
        .execute();
    }
    for (const policy of FAILURE_POLICIES) {
      await trx
        .updateTable('e2ee_recovery_allowed_failure_policies')
        .set({ is_enabled: allowedFailurePolicies.includes(policy) })
        .where('failure_policy', '=', policy)
        .execute();
    }
    await trx
      .updateTable('e2ee_recovery_allowed_secret_kinds')
      .set({ is_enabled: false })
      .execute();
    await trx
      .updateTable('e2ee_recovery_threshold_approval_ttl_options')
      .set({ is_enabled: false })
      .execute();
    for (const ttlHours of thresholdApprovalTtlHoursOptions) {
      await trx
        .insertInto('e2ee_recovery_threshold_approval_ttl_options')
        .values({
          ttl_hours: ttlHours,
          is_enabled: true
        })
        .onConflict((oc) => oc.column('ttl_hours').doUpdateSet({
          is_enabled: true
        }))
        .execute();
    }
    for (const policy of allowedSecretPolicies) {
      await trx
        .updateTable('e2ee_recovery_allowed_secret_kinds')
        .set({
          secret_format: policy.secretFormat,
          min_length: policy.minLength,
          max_length: policy.maxLength,
          is_enabled: true
        })
        .where('secret_kind', '=', policy.secretKind)
        .execute();
    }
    await trx
      .updateTable('e2ee_recovery_policy_defaults')
      .set({
        default_mode: defaultMode,
        default_provider_id: defaultProviderId,
        default_provider_trust: defaultProviderTrust,
        default_secret_kind: defaultSecretKind,
        default_failure_policy: defaultFailurePolicy,
        default_auth_gate: defaultAuthGate,
        default_identity_key_mode: defaultIdentityKeyMode,
        default_rotation_access_behavior: defaultRotationAccessBehavior,
        max_backup_bytes: maxBackupBytes,
        max_retained_generations: maxRetainedGenerations,
        threshold_k: defaultMode === 'threshold' ? thresholdK : null,
        threshold_n: defaultMode === 'threshold' ? thresholdN : null,
        default_threshold_approval_ttl_hours: defaultThresholdApprovalTtlHours,
        updated_at: new Date()
      })
      .where('singleton_id', '=', true)
      .execute();
    return await readRecoveryAdminState(trx);
  });
}

export async function enrollRecoveryProviderIdentityKey({ providerId, identityPublicKey }) {
  assertRecoveryPersistenceReady();
  const normalizedProviderId = requireUuid(providerId, 'providerId');
  const provider = await db().transaction().execute(async (trx) => (
    await recoveryProviderService.enrollProviderIdentityKey(trx, {
      providerId: normalizedProviderId,
      identityPublicKey
    })
  ));
  return {
    provider
  };
}

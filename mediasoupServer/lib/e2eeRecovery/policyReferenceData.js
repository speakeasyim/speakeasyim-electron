import { db } from '../kyselyDb.js';
import { readDatabaseBoolean } from '../databaseBoolean.js';
import {
  RECOVERY_ALLOWED_ACCOUNT_CLEANUP,
  RECOVERY_ALLOWED_AUTH_GATES,
  RECOVERY_ALLOWED_FAILURE_POLICIES,
  RECOVERY_ALLOWED_IDENTITY_KEY_MODES,
  RECOVERY_ALLOWED_MODES,
  RECOVERY_ALLOWED_PROVIDER_TRUST,
  RECOVERY_ALLOWED_ROTATION_ACCESS,
  RECOVERY_ALLOWED_SECRET_KINDS,
  RECOVERY_THRESHOLD_APPROVAL_TTL_OPTIONS
} from '../e2eeRecoveryReferenceData.js';
import {
  ACCOUNT_CLEANUP_POLICIES,
  RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
  assertRecoveryPersistenceReady,
  AUTH_GATES,
  FAILURE_POLICIES,
  IDENTITY_KEY_MODES,
  PROVIDER_TRUST_MODES,
  RECOVERY_MODES,
  OFFERED_RECOVERY_MODES,
  recoveryReferenceDataError,
  requireEnum,
  requireNullableSafeInteger,
  requireNullableUuid,
  requireSafeInteger,
  ROTATION_ACCESS_BEHAVIORS,
  SECRET_FORMATS,
  SECRET_KINDS
} from './contracts.js';
import { policyRowToPublicPolicy } from './mappers.js';
import { requireProviderCompatibleWithMode } from './providerCompat.js';

export async function selectAllowedValues(trx, tableName, columnName) {
  const rows = await trx
    .selectFrom(tableName)
    .select(columnName)
    .where('is_enabled', '=', true)
    .orderBy(columnName, 'asc')
    .execute();
  return rows.map((row) => String(row[columnName]));
}

export async function selectSecretPolicies(trx) {
  const rows = await trx
    .selectFrom('e2ee_recovery_allowed_secret_kinds')
    .select(['secret_kind', 'secret_format', 'min_length', 'max_length'])
    .where('is_enabled', '=', true)
    .orderBy('secret_kind', 'asc')
    .execute();
  return rows.map((row) => ({
    secretKind: String(row.secret_kind),
    secretFormat: requireEnum(row.secret_format, SECRET_FORMATS, 'secretFormat'),
    minLength: Number(row.min_length),
    maxLength: Number(row.max_length)
  }));
}

export async function selectFailurePolicies(trx) {
  const rows = await trx
    .selectFrom('e2ee_recovery_allowed_failure_policies')
    .select(['failure_policy', 'max_attempts', 'backoff_seconds'])
    .where('is_enabled', '=', true)
    .orderBy('failure_policy', 'asc')
    .execute();
  return rows.map((row) => ({
    failurePolicy: String(row.failure_policy),
    maxAttempts: Number(row.max_attempts),
    backoffSeconds: Number(row.backoff_seconds)
  }));
}

export async function selectThresholdApprovalTtlHoursOptions(trx) {
  const rows = await trx
    .selectFrom('e2ee_recovery_threshold_approval_ttl_options')
    .select(['ttl_hours'])
    .where('is_enabled', '=', true)
    .orderBy('ttl_hours', 'asc')
    .execute();
  return rows.map((row) => Number(row.ttl_hours));
}

export async function getEffectivePolicy(trx, userId) {
  const userPolicy = await trx
    .selectFrom('e2ee_recovery_user_policies')
    .selectAll()
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (userPolicy) {
    return policyRowToPublicPolicy(userPolicy, 'user');
  }

  const rolePolicy = await trx
    .selectFrom('e2ee_recovery_role_policies as policy')
    .innerJoin('user_role_scopes as scope', 'scope.role_id', 'policy.role_id')
    .innerJoin('roles as role', 'role.id', 'policy.role_id')
    .selectAll('policy')
    .where('scope.user_id', '=', userId)
    .where('scope.room_id', 'is', null)
    .orderBy('policy.policy_priority', 'desc')
    .orderBy('role.name', 'asc')
    .executeTakeFirst();
  if (rolePolicy) {
    return policyRowToPublicPolicy(rolePolicy, 'global_rbac_role');
  }

  const defaultPolicy = await trx
    .selectFrom('e2ee_recovery_policy_defaults')
    .select([
      'default_mode',
      'default_provider_id',
      'default_provider_trust',
      'default_secret_kind',
      'default_failure_policy',
      'default_auth_gate',
      'default_identity_key_mode',
      'default_rotation_access_behavior',
      'max_backup_bytes',
      'max_retained_generations',
      'threshold_k',
      'threshold_n',
      'default_threshold_approval_ttl_hours',
      'updated_at'
    ])
    .where('singleton_id', '=', true)
    .executeTakeFirst();
  if (!defaultPolicy) {
    throw recoveryReferenceDataError('server default recovery policy row is missing');
  }
  return policyRowToPublicPolicy(defaultPolicy, 'server_default');
}

function valueMatchesReference(actual, expected) {
  if (expected === null) {
    return actual === null || actual === undefined;
  }
  if (typeof expected === 'number') {
    return Number(actual) === expected;
  }
  if (typeof expected === 'boolean') {
    return actual === expected || Number(actual) === Number(expected);
  }
  return String(actual) === String(expected);
}

function assertReferenceFields(row, expected, label) {
  for (const [fieldName, expectedValue] of Object.entries(expected)) {
    if (fieldName === 'singleton_id') {
      continue;
    }
    if (!valueMatchesReference(row[fieldName], expectedValue)) {
      throw recoveryReferenceDataError(`${label}.${fieldName} does not match canonical recovery reference data`);
    }
  }
}

async function assertReferenceRowsPresent(trx, {
  tableName,
  keyColumn,
  expectedRows,
  label,
  validateFields = true
}) {
  const expectedKeys = expectedRows.map((row) => row[keyColumn]);
  const rows = await trx
    .selectFrom(tableName)
    .selectAll()
    .where(keyColumn, 'in', expectedKeys)
    .execute();
  const rowsByKey = new Map(rows.map((row) => [String(row[keyColumn]), row]));

  for (const expectedRow of expectedRows) {
    const key = String(expectedRow[keyColumn]);
    const row = rowsByKey.get(key);
    if (!row) {
      throw recoveryReferenceDataError(`${label} ${key} row is missing`);
    }
    if (validateFields) {
      assertReferenceFields(row, expectedRow, `${label} ${key}`);
    }
  }

  return rowsByKey;
}

function assertEnabledFlag(row, label) {
  if (!readDatabaseBoolean(row.is_enabled)) {
    throw recoveryReferenceDataError(`${label} is disabled`);
  }
}

async function assertEnabledReferenceRows(trx, {
  tableName,
  keyColumn,
  expectedRows,
  label
}) {
  const rowsByKey = await assertReferenceRowsPresent(trx, {
    tableName,
    keyColumn,
    expectedRows,
    label
  });
  const expectedKeys = expectedRows.map((row) => row[keyColumn]);

  for (const expectedRow of expectedRows) {
    const key = String(expectedRow[keyColumn]);
    const row = rowsByKey.get(key);
    assertEnabledFlag(row, `${label} ${key}`);
  }

  const enabledRows = await trx
    .selectFrom(tableName)
    .select([keyColumn])
    .where('is_enabled', '=', true)
    .orderBy(keyColumn, 'asc')
    .execute();
  const enabledKeys = enabledRows.map((row) => String(row[keyColumn])).sort();
  const sortedExpectedKeys = expectedKeys.map(String).sort();
  if (
    enabledKeys.length !== sortedExpectedKeys.length ||
    enabledKeys.some((key, index) => key !== sortedExpectedKeys[index])
  ) {
    throw recoveryReferenceDataError(`${label} enabled set does not match canonical recovery reference data`);
  }
}

async function assertEnabledRowsSupported(trx, {
  tableName,
  keyColumn,
  supportedValues,
  label
}) {
  const enabledRows = await trx
    .selectFrom(tableName)
    .select([keyColumn])
    .where('is_enabled', '=', true)
    .execute();

  for (const row of enabledRows) {
    const key = String(row[keyColumn]);
    if (!supportedValues.has(key)) {
      throw recoveryReferenceDataError(`${label} ${key} is not supported`);
    }
  }

  return new Set(enabledRows.map((row) => String(row[keyColumn])));
}

async function assertEnabledSecretPoliciesReady(trx) {
  await assertReferenceRowsPresent(trx, {
    tableName: 'e2ee_recovery_allowed_secret_kinds',
    keyColumn: 'secret_kind',
    expectedRows: RECOVERY_ALLOWED_SECRET_KINDS,
    label: 'recovery secret kind',
    validateFields: false
  });

  const enabledRows = await trx
    .selectFrom('e2ee_recovery_allowed_secret_kinds')
    .select(['secret_kind', 'secret_format', 'min_length', 'max_length'])
    .where('is_enabled', '=', true)
    .execute();

  const enabledSecretKinds = new Set();
  for (const row of enabledRows) {
    let secretKind;
    let secretFormat;
    let minLength;
    let maxLength;
    try {
      secretKind = requireEnum(row.secret_kind, SECRET_KINDS, 'recovery secret kind');
      secretFormat = requireEnum(row.secret_format, SECRET_FORMATS, `recovery secret kind ${secretKind}.secret_format`);
      minLength = requireSafeInteger(Number(row.min_length), `recovery secret kind ${secretKind}.min_length`, { min: 1 });
      maxLength = requireSafeInteger(Number(row.max_length), `recovery secret kind ${secretKind}.max_length`, { min: minLength });
    } catch (error) {
      throw recoveryReferenceDataError(error.message);
    }
    if (secretKind === 'pin' && (secretFormat !== 'digits' || minLength !== 8 || maxLength !== 64)) {
      throw recoveryReferenceDataError('recovery secret kind pin must remain digits with length 8-64');
    }
    if (secretKind === 'passphrase' && secretFormat !== 'text') {
      throw recoveryReferenceDataError('recovery secret kind passphrase must use text format');
    }
    enabledSecretKinds.add(secretKind);
  }

  return enabledSecretKinds;
}

async function assertEnabledThresholdApprovalTtlOptionsReady(trx) {
  await assertReferenceRowsPresent(trx, {
    tableName: 'e2ee_recovery_threshold_approval_ttl_options',
    keyColumn: 'ttl_hours',
    expectedRows: RECOVERY_THRESHOLD_APPROVAL_TTL_OPTIONS,
    label: 'recovery threshold approval TTL',
    validateFields: false
  });

  const enabledRows = await trx
    .selectFrom('e2ee_recovery_threshold_approval_ttl_options')
    .select(['ttl_hours'])
    .where('is_enabled', '=', true)
    .execute();

  const enabledTtlHours = new Set();
  for (const row of enabledRows) {
    let ttlHours;
    try {
      ttlHours = requireSafeInteger(Number(row.ttl_hours), 'recovery threshold approval TTL', { min: 1, max: 168 });
    } catch (error) {
      throw recoveryReferenceDataError(error.message);
    }
    enabledTtlHours.add(ttlHours);
  }

  return enabledTtlHours;
}

function requireServerDefaultPolicyContract(defaultPolicy) {
  const defaultMode = requireEnum(defaultPolicy.default_mode, RECOVERY_MODES, 'serverDefaultPolicy.defaultMode');
  const defaultProviderId = requireNullableUuid(defaultPolicy.default_provider_id, 'serverDefaultPolicy.defaultProviderId');
  requireEnum(defaultPolicy.default_provider_trust, PROVIDER_TRUST_MODES, 'serverDefaultPolicy.defaultProviderTrust');
  const defaultSecretKind = requireEnum(defaultPolicy.default_secret_kind, SECRET_KINDS, 'serverDefaultPolicy.defaultSecretKind');
  const defaultFailurePolicy = requireEnum(defaultPolicy.default_failure_policy, FAILURE_POLICIES, 'serverDefaultPolicy.defaultFailurePolicy');
  requireEnum(defaultPolicy.default_auth_gate, AUTH_GATES, 'serverDefaultPolicy.defaultAuthGate');
  requireEnum(defaultPolicy.default_identity_key_mode, IDENTITY_KEY_MODES, 'serverDefaultPolicy.defaultIdentityKeyMode');
  requireEnum(
    defaultPolicy.default_rotation_access_behavior,
    ROTATION_ACCESS_BEHAVIORS,
    'serverDefaultPolicy.defaultRotationAccessBehavior'
  );
  requireEnum(
    defaultPolicy.default_account_cleanup_policy,
    ACCOUNT_CLEANUP_POLICIES,
    'serverDefaultPolicy.defaultAccountCleanupPolicy'
  );
  requireSafeInteger(Number(defaultPolicy.max_backup_bytes), 'serverDefaultPolicy.maxBackupBytes', {
    min: 1,
    max: RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
  });
  requireSafeInteger(Number(defaultPolicy.max_retained_generations), 'serverDefaultPolicy.maxRetainedGenerations', { min: 1 });
  const thresholdK = requireNullableSafeInteger(
    defaultPolicy.threshold_k === undefined ? null : defaultPolicy.threshold_k,
    'serverDefaultPolicy.thresholdK',
    { min: 1 }
  );
  const thresholdN = requireNullableSafeInteger(
    defaultPolicy.threshold_n === undefined ? null : defaultPolicy.threshold_n,
    'serverDefaultPolicy.thresholdN',
    { min: 1 }
  );
  requireSafeInteger(Number(defaultPolicy.account_cleanup_grace_days), 'serverDefaultPolicy.accountCleanupGraceDays', { min: 0 });
  const defaultThresholdApprovalTtlHours = requireSafeInteger(
    Number(defaultPolicy.default_threshold_approval_ttl_hours),
    'serverDefaultPolicy.defaultThresholdApprovalTtlHours',
    { min: 1, max: 168 }
  );

  if ((defaultMode === 'disabled' || defaultMode === 'software_only') !== (defaultProviderId === null)) {
    throw new Error('serverDefaultPolicy.defaultProviderId must match defaultMode');
  }
  if (defaultMode === 'threshold') {
    if (thresholdK === null || thresholdN === null || thresholdN < thresholdK) {
      throw new Error('serverDefaultPolicy.threshold must be valid for threshold recovery');
    }
  } else if (thresholdK !== null || thresholdN !== null) {
    throw new Error('serverDefaultPolicy.threshold must be null unless defaultMode is threshold');
  }

  return {
    defaultMode,
    defaultSecretKind,
    defaultFailurePolicy,
    defaultThresholdApprovalTtlHours
  };
}

async function assertServerDefaultPolicyAllowed(trx, {
  defaultMode,
  defaultSecretKind,
  defaultFailurePolicy,
  defaultThresholdApprovalTtlHours,
  enabledModes,
  enabledSecretKinds,
  enabledFailurePolicies,
  enabledTtlHours
}) {
  if (defaultMode !== 'disabled' && !enabledModes.has(defaultMode)) {
    throw recoveryReferenceDataError('serverDefaultPolicy.defaultMode must be enabled in recovery modes');
  }
  if (!enabledSecretKinds.has(defaultSecretKind)) {
    throw recoveryReferenceDataError('serverDefaultPolicy.defaultSecretKind must be enabled in recovery secret kinds');
  }
  if (!enabledFailurePolicies.has(defaultFailurePolicy)) {
    throw recoveryReferenceDataError('serverDefaultPolicy.defaultFailurePolicy must be enabled in recovery failure policies');
  }
  if (!enabledTtlHours.has(defaultThresholdApprovalTtlHours)) {
    throw recoveryReferenceDataError(
      'serverDefaultPolicy.defaultThresholdApprovalTtlHours must be enabled in recovery threshold approval TTL options'
    );
  }
}

async function assertDefaultProviderCompatibility(trx, defaultPolicy, publicPolicy) {
  const defaultMode = String(defaultPolicy.default_mode);
  const providerId = defaultPolicy.default_provider_id === null ? null : String(defaultPolicy.default_provider_id);
  if (defaultMode === 'disabled' || defaultMode === 'software_only') {
    if (providerId !== null) {
      throw recoveryReferenceDataError('server default provider must be null for disabled/software-only recovery');
    }
    return;
  }
  if (!providerId) {
    throw recoveryReferenceDataError('server default provider is required for provider-backed recovery');
  }
  await requireProviderCompatibleWithMode(trx, {
    recoveryMode: defaultMode,
    providerId,
    providerTrust: String(defaultPolicy.default_provider_trust)
  }, publicPolicy, { requireEnrolledIdentityKey: false });
}

export async function assertRecoveryPolicyReferenceDataReady() {
  assertRecoveryPersistenceReady();
  await db().transaction().execute(async (trx) => {
    const publicPolicy = await getEffectivePolicy(trx, '__recovery_reference_data_startup_probe__');
    if (publicPolicy.source !== 'server_default') {
      throw recoveryReferenceDataError('startup invariant must resolve the server default policy');
    }

    const defaultPolicy = await trx
      .selectFrom('e2ee_recovery_policy_defaults')
      .select([
        'default_mode',
        'default_provider_id',
        'default_provider_trust',
        'default_secret_kind',
        'default_failure_policy',
        'default_auth_gate',
        'default_identity_key_mode',
        'default_rotation_access_behavior',
        'default_account_cleanup_policy',
        'max_backup_bytes',
        'max_retained_generations',
        'threshold_k',
        'threshold_n',
        'account_cleanup_grace_days',
        'default_threshold_approval_ttl_hours'
      ])
      .where('singleton_id', '=', true)
      .executeTakeFirst();
    if (!defaultPolicy) {
      throw recoveryReferenceDataError('server default recovery policy row is missing');
    }
    let serverDefaultContract;
    try {
      serverDefaultContract = requireServerDefaultPolicyContract(defaultPolicy);
    } catch (error) {
      throw recoveryReferenceDataError(error.message);
    }

    await assertReferenceRowsPresent(trx, {
      tableName: 'e2ee_recovery_allowed_modes',
      keyColumn: 'mode',
      expectedRows: RECOVERY_ALLOWED_MODES,
      label: 'recovery mode'
    });
    await assertEnabledReferenceRows(trx, {
      tableName: 'e2ee_recovery_allowed_provider_trust',
      keyColumn: 'provider_trust',
      expectedRows: RECOVERY_ALLOWED_PROVIDER_TRUST,
      label: 'recovery provider trust'
    });
    await assertReferenceRowsPresent(trx, {
      tableName: 'e2ee_recovery_allowed_failure_policies',
      keyColumn: 'failure_policy',
      expectedRows: RECOVERY_ALLOWED_FAILURE_POLICIES,
      label: 'recovery failure policy'
    });
    await assertEnabledReferenceRows(trx, {
      tableName: 'e2ee_recovery_allowed_auth_gates',
      keyColumn: 'auth_gate',
      expectedRows: RECOVERY_ALLOWED_AUTH_GATES,
      label: 'recovery auth gate'
    });
    await assertEnabledReferenceRows(trx, {
      tableName: 'e2ee_recovery_allowed_identity_key_modes',
      keyColumn: 'identity_key_mode',
      expectedRows: RECOVERY_ALLOWED_IDENTITY_KEY_MODES,
      label: 'recovery identity key mode'
    });
    await assertEnabledReferenceRows(trx, {
      tableName: 'e2ee_recovery_allowed_rotation_access',
      keyColumn: 'rotation_access_behavior',
      expectedRows: RECOVERY_ALLOWED_ROTATION_ACCESS,
      label: 'recovery rotation access'
    });
    await assertEnabledReferenceRows(trx, {
      tableName: 'e2ee_recovery_allowed_account_cleanup',
      keyColumn: 'account_cleanup_policy',
      expectedRows: RECOVERY_ALLOWED_ACCOUNT_CLEANUP,
      label: 'recovery account cleanup'
    });
    const enabledModes = await assertEnabledRowsSupported(trx, {
      tableName: 'e2ee_recovery_allowed_modes',
      keyColumn: 'mode',
      supportedValues: new Set(['disabled', ...OFFERED_RECOVERY_MODES]),
      label: 'recovery mode'
    });
    const enabledSecretKinds = await assertEnabledSecretPoliciesReady(trx);
    const enabledFailurePolicies = await assertEnabledRowsSupported(trx, {
      tableName: 'e2ee_recovery_allowed_failure_policies',
      keyColumn: 'failure_policy',
      supportedValues: FAILURE_POLICIES,
      label: 'recovery failure policy'
    });
    const enabledTtlHours = await assertEnabledThresholdApprovalTtlOptionsReady(trx);
    await assertServerDefaultPolicyAllowed(trx, {
      ...serverDefaultContract,
      enabledModes,
      enabledSecretKinds,
      enabledFailurePolicies,
      enabledTtlHours
    });
    await assertDefaultProviderCompatibility(trx, defaultPolicy, publicPolicy);
  });
}

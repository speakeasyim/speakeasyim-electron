import { OFFERED_RECOVERY_MODES } from './e2eeRecovery/contracts.js';
import { db, isSqlite } from './kyselyDb.js';
import { RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES } from '../../shared/e2eeRecoveryBinaryContract.mjs';

export const E2EE_RECOVERY_REFERENCE_DATA_VERSION = 'e2ee-recovery-reference-data-v1';

export const RECOVERY_DEFAULT_POLICY = Object.freeze({
  singleton_id: true,
  default_mode: 'disabled',
  default_provider_id: null,
  default_provider_trust: 'pinned_key',
  default_secret_kind: 'passphrase',
  default_failure_policy: 'timed_backoff',
  default_auth_gate: 'account_plus_recovery_secret',
  default_identity_key_mode: 'preserve_user_key',
  default_rotation_access_behavior: 'restore_then_rekey',
  default_account_cleanup_policy: 'grace_period_purge',
  max_backup_bytes: RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
  max_retained_generations: 2,
  threshold_k: null,
  threshold_n: null,
  account_cleanup_grace_days: 30,
  default_threshold_approval_ttl_hours: 24
});

export const RECOVERY_ALLOWED_MODES = Object.freeze([
  Object.freeze({ mode: 'disabled' }),
  Object.freeze({ mode: 'software_only' }),
  Object.freeze({ mode: 'threshold' }),
  Object.freeze({ mode: 'hardware_enclave' }),
  Object.freeze({ mode: 'external_helper' })
]);

    export const RECOVERY_ALLOWED_PROVIDER_TRUST = Object.freeze([
  Object.freeze({ provider_trust: 'pinned_key' })
]);

export const RECOVERY_ALLOWED_SECRET_KINDS = Object.freeze([
  Object.freeze({ secret_kind: 'pin', min_length: 8, max_length: 64, secret_format: 'digits' }),
  Object.freeze({ secret_kind: 'passphrase', min_length: 16, max_length: 256, secret_format: 'text' })
]);

export const RECOVERY_ALLOWED_FAILURE_POLICIES = Object.freeze([
  Object.freeze({ failure_policy: 'timed_backoff', max_attempts: 10, backoff_seconds: 300 })
]);

export const RECOVERY_ALLOWED_AUTH_GATES = Object.freeze([
  Object.freeze({ auth_gate: 'account_plus_recovery_secret' }),
  Object.freeze({ auth_gate: 'recovery_secret_only' })
]);

export const RECOVERY_ALLOWED_IDENTITY_KEY_MODES = Object.freeze([
  Object.freeze({ identity_key_mode: 'preserve_user_key' }),
  Object.freeze({ identity_key_mode: 'rotate_user_key' })
]);

export const RECOVERY_ALLOWED_ROTATION_ACCESS = Object.freeze([
  Object.freeze({ rotation_access_behavior: 'require_readd' }),
  Object.freeze({ rotation_access_behavior: 'restore_then_rekey' })
]);

export const RECOVERY_ALLOWED_ACCOUNT_CLEANUP = Object.freeze([
  Object.freeze({ account_cleanup_policy: 'immediate_purge' }),
  Object.freeze({ account_cleanup_policy: 'grace_period_purge' })
]);

export const RECOVERY_THRESHOLD_APPROVAL_TTL_OPTIONS = Object.freeze([
  Object.freeze({ ttl_hours: 1 }),
  Object.freeze({ ttl_hours: 8 }),
  Object.freeze({ ttl_hours: 24 }),
  Object.freeze({ ttl_hours: 72 }),
  Object.freeze({ ttl_hours: 168 })
]);

function singletonIdValue() {
  return isSqlite() ? 1 : true;
}

function withEnabled(row) {
  return {
    ...row,
    is_enabled: true
  };
}

export async function seedRecoveryReferenceData(database = db()) {
  const defaultPolicy = {
    ...RECOVERY_DEFAULT_POLICY,
    singleton_id: singletonIdValue()
  };

  await database.transaction().execute(async (trx) => {
    await trx
      .insertInto('e2ee_recovery_allowed_modes')
      .values(RECOVERY_ALLOWED_MODES.map(row => ({ ...row, is_enabled: row.mode === 'disabled' || OFFERED_RECOVERY_MODES.has(row.mode) })))
      .onConflict((oc) => oc.column('mode').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_allowed_provider_trust')
      .values(RECOVERY_ALLOWED_PROVIDER_TRUST.map(withEnabled))
      .onConflict((oc) => oc.column('provider_trust').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_allowed_secret_kinds')
      .values(RECOVERY_ALLOWED_SECRET_KINDS.map(withEnabled))
      .onConflict((oc) => oc.column('secret_kind').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_allowed_failure_policies')
      .values(RECOVERY_ALLOWED_FAILURE_POLICIES.map(withEnabled))
      .onConflict((oc) => oc.column('failure_policy').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_allowed_auth_gates')
      .values(RECOVERY_ALLOWED_AUTH_GATES.map(withEnabled))
      .onConflict((oc) => oc.column('auth_gate').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_allowed_identity_key_modes')
      .values(RECOVERY_ALLOWED_IDENTITY_KEY_MODES.map(withEnabled))
      .onConflict((oc) => oc.column('identity_key_mode').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_allowed_rotation_access')
      .values(RECOVERY_ALLOWED_ROTATION_ACCESS.map(withEnabled))
      .onConflict((oc) => oc.column('rotation_access_behavior').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_allowed_account_cleanup')
      .values(RECOVERY_ALLOWED_ACCOUNT_CLEANUP.map(withEnabled))
      .onConflict((oc) => oc.column('account_cleanup_policy').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_threshold_approval_ttl_options')
      .values(RECOVERY_THRESHOLD_APPROVAL_TTL_OPTIONS.map(withEnabled))
      .onConflict((oc) => oc.column('ttl_hours').doNothing())
      .execute();

    await trx
      .insertInto('e2ee_recovery_policy_defaults')
      .values(defaultPolicy)
      .onConflict((oc) => oc.column('singleton_id').doNothing())
      .execute();
  });
}

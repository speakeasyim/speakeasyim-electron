import crypto from 'crypto';
import { sql } from '../kyselyDb.js';
import { isoTimestamp, normalizeDate } from '../serverDateTime.js';
import {
  RECOVERY_PROVIDER_ASSERTION_VERSION,
  recoveryProviderService
} from '../e2eeRecoveryProviderService.js';
import { createCodedError } from '../e2eeDeviceCredentialDb.js';
import {
  ACTIVE_RECOVERY_MODES,
  AUTH_GATES,
  RECOVERY_LOGIN_TOKEN_PURPOSE,
  RECOVERY_OPAQUE_LOGIN_SESSION_TTL_MS,
  encodeBase64Url,
  lockForUpdate,
  requireEnum,
  requireString,
  requireUuid
} from './contracts.js';
import { requireRecordProviderKeyPinIntact } from './providerCompat.js';

export function hashRecoveryLoginToken(recoveryLoginToken) {
  return crypto
    .createHash('sha256')
    .update(requireString(recoveryLoginToken, 'recoveryLoginToken'))
    .digest('base64url');
}

export async function insertRecoverySecurityNotice(trx, {
  userId,
  serverProfileId,
  recordId = null,
  noticeKind,
  visibleNotice,
  encryptedNoticeRef
}) {
  await trx
    .insertInto('e2ee_recovery_security_notices')
    .values({
      user_id: requireString(userId, 'userId'),
      server_profile_id: requireString(serverProfileId, 'serverProfileId'),
      record_id: recordId === null ? null : requireUuid(recordId, 'recordId'),
      notice_kind: requireString(noticeKind, 'noticeKind'),
      visible_notice: requireString(visibleNotice, 'visibleNotice'),
      encrypted_notice_ref: requireString(encryptedNoticeRef, 'encryptedNoticeRef')
    })
    .execute();
}

export async function requireAttemptAllowed(trx, { recordId, userId, serverProfileId }) {
  const record = await trx
    .selectFrom('e2ee_recovery_opaque_records')
    .select(['record_id', 'state'])
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!record) {
    throw new Error('recovery record was not found');
  }
  if (record.state !== 'active') {
    throw new Error('recovery record is not active');
  }
  const lockedUntil = await readRecoveryAttemptBackoff(trx, { recordId, userId, serverProfileId });
  if (lockedUntil !== null) throw recoveryAttemptBackoffError(lockedUntil);
  return record;
}

export async function readRecoveryAttemptBackoff(trx, { recordId, userId, serverProfileId }) {
  const row = await trx
    .selectFrom('e2ee_recovery_attempts')
    .select(['locked_until'])
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('locked_until', 'is not', null)
    .where('locked_until', '>', new Date())
    .orderBy('locked_until', 'desc')
    .executeTakeFirst();
  return row ? normalizeDate(row.locked_until, 'recoveryAttempt.lockedUntil') : null;
}

export function recoveryAttemptBackoffError(lockedUntil) {
  const minutes = Math.max(1, Math.ceil((lockedUntil.getTime() - Date.now()) / 60_000));
  return createCodedError('E2EE_RECOVERY_ATTEMPT_BACKOFF', `Too many recovery attempts. Wait ${minutes} minute${minutes === 1 ? '' : 's'}, then try again.`);
}

export async function requireNoBlockingRecoveryConsent(trx, { recordId, userId }) {
  const consent = await trx
    .selectFrom('e2ee_recovery_consents')
    .select(['consent_kind', 'consent_state'])
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('consent_state', 'in', ['pending', 'rejected'])
    .orderBy('created_at', 'desc').orderBy('consent_id', 'desc')
    .executeTakeFirst();
  if (!consent) {
    return;
  }
  if (consent.consent_state === 'pending') {
    throw new Error(`recovery ${consent.consent_kind} consent is required before recovery can continue`);
  }
  throw new Error(`recovery ${consent.consent_kind} consent was rejected`);
}

// Consume the single-use authorization bound to this recovery session.
export async function requireRecoveryLoginTokenInTransaction(trx, {
  recordId,
  userId,
  serverProfileId,
  recoveryLoginToken
}) {
  const normalizedRecordId = requireUuid(recordId, 'recordId');
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const tokenHash = hashRecoveryLoginToken(recoveryLoginToken);
  const token = await trx
    .selectFrom('e2ee_recovery_login_tokens')
    .selectAll()
    .where('token_hash', '=', tokenHash)
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!token) {
    throw createCodedError(
      'E2EE_RECOVERY_LOGIN_TOKEN_INVALID',
      'a fresh recovery-secret login is required'
    );
  }
  if (
    String(token.user_id) !== normalizedUserId ||
    String(token.server_profile_id) !== normalizedServerProfileId ||
    String(token.record_id) !== normalizedRecordId ||
    String(token.purpose) !== RECOVERY_LOGIN_TOKEN_PURPOSE
  ) {
    throw createCodedError(
      'E2EE_RECOVERY_LOGIN_TOKEN_INVALID',
      'recovery-secret login token does not match this recovery record'
    );
  }
  if (token.consumed_at !== null) {
    throw createCodedError(
      'E2EE_RECOVERY_LOGIN_TOKEN_USED',
      'recovery-secret login token was already used'
    );
  }
  if (normalizeDate(token.expires_at, 'recoveryLoginToken.expiresAt').getTime() <= Date.now()) {
    throw createCodedError(
      'E2EE_RECOVERY_LOGIN_TOKEN_EXPIRED',
      'recovery-secret login token expired'
    );
  }
  return { tokenId: String(token.token_id) };
}

export async function consumeRecoveryLoginTokenInTransaction(trx, {
  recordId,
  userId,
  serverProfileId,
  recoveryLoginToken
}) {
  const token = await requireRecoveryLoginTokenInTransaction(trx, {
    recordId,
    userId,
    serverProfileId,
    recoveryLoginToken
  });
  const consumedAt = new Date();
  await trx
    .updateTable('e2ee_recovery_login_tokens')
    .set({ consumed_at: consumedAt })
    .where('token_id', '=', token.tokenId)
    .execute();
  return {
    tokenId: token.tokenId,
    consumedAt
  };
}

async function requireThresholdRecoveryApproved(trx, { recordId, userId, serverProfileId, quorumK }) {
  if (quorumK === null) {
    throw createCodedError('E2EE_RECOVERY_THRESHOLD_QUORUM_UNPINNED', "This threshold backup can no longer be approved, because the server's threshold settings were removed. Set up recovery again on a trusted device.");
  }
  const latest = await trx
    .selectFrom('e2ee_recovery_backups')
    .select(['recovery_generation'])
    .where('record_id', '=', recordId)
    .where('retention_state', '=', 'latest')
    .executeTakeFirst();
  if (!latest) {
    throw new Error('threshold recovery requires a latest backup generation');
  }
  const request = await trx
    .selectFrom('e2ee_recovery_threshold_requests')
    .selectAll()
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('recovery_generation', '=', Number(latest.recovery_generation))
    .where('request_state', 'in', ['pending', 'approved'])
    .where('expires_at', '>', new Date())
    .orderBy('created_at', 'desc')
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!request) {
    throw new Error('threshold recovery approval request is required');
  }
  const approvals = await trx
    .selectFrom('e2ee_recovery_threshold_approvals')
    .select(['approved_by_user_id'])
    .where('request_id', '=', request.request_id)
    .where('approval_state', '=', 'approved')
    .where('expires_at', '>', new Date())
    .where('consumed_at', 'is', null)
    .$call(lockForUpdate)
    .execute();
  const distinctApprovers = new Set(approvals.map((approval) => String(approval.approved_by_user_id)));
  distinctApprovers.delete(userId);
  if (distinctApprovers.size < Number(quorumK)) {
    throw new Error('threshold recovery requires distinct other-admin quorum approval');
  }
  return request;
}

export async function consumeThresholdRecoveryApprovalInTransaction(trx, {
  requestId,
  recordId,
  userId,
  serverProfileId,
  recoveryGeneration
}) {
  const normalizedRequestId = requireUuid(requestId, 'requestId');
  await trx
    .updateTable('e2ee_recovery_threshold_approvals')
    .set({ consumed_at: new Date() })
    .where('request_id', '=', normalizedRequestId)
    .where('record_id', '=', recordId)
    .where('approval_state', '=', 'approved')
    .where('consumed_at', 'is', null)
    .execute();
  const consumedAt = new Date();
  const update = await trx
    .updateTable('e2ee_recovery_threshold_requests')
    .set({
      request_state: 'consumed',
      consumed_at: consumedAt
    })
    .where('request_id', '=', normalizedRequestId)
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('recovery_generation', '=', recoveryGeneration)
    .where('request_state', 'in', ['pending', 'approved'])
    .where('expires_at', '>', consumedAt)
    .executeTakeFirst();
  return Number(update.numUpdatedRows ?? 0) === 1 ? normalizedRequestId : null;
}

export async function requireRecoveryAuthGateSatisfied(trx, {
  recordId,
  userId,
  serverProfileId,
  recoveryLoginToken
}) {
  const record = await trx
    .selectFrom('e2ee_recovery_opaque_records')
    .select(['auth_gate'])
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('state', '=', 'active')
    .executeTakeFirst();
  if (!record) {
    throw new Error('active recovery record was not found');
  }
  const authGate = requireEnum(record.auth_gate, AUTH_GATES, 'authGate');
  await requireRecoveryLoginTokenInTransaction(trx, {
    recordId,
    userId,
    serverProfileId,
    recoveryLoginToken
  });
  return authGate;
}

export async function requireRecoveryProviderCheckSatisfied(trx, { recordId, userId, serverProfileId }) {
  const record = await trx
    .selectFrom('e2ee_recovery_opaque_records')
    .select(['recovery_mode', 'provider_id', 'provider_key_fingerprint_sha256', 'threshold_k'])
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('state', '=', 'active')
    .executeTakeFirst();
  if (!record) {
    throw new Error('active recovery record was not found');
  }
  await requireNoBlockingRecoveryConsent(trx, { recordId, userId });
  const recoveryMode = requireEnum(record.recovery_mode, ACTIVE_RECOVERY_MODES, 'recoveryMode');
  if (recoveryMode === 'software_only') {
    return { recoveryMode, thresholdRequestId: null };
  }
  await requireRecordProviderKeyPinIntact(trx, record);
  if (recoveryMode === 'threshold') {
    const request = await requireThresholdRecoveryApproved(trx, {
      recordId,
      userId,
      serverProfileId,
      quorumK: record.threshold_k
    });
    return { recoveryMode, thresholdRequestId: String(request.request_id) };
  }
  const requiredCheckKind = recoveryMode === 'hardware_enclave'
    ? 'enclave_attestation'
    : 'external_helper_authorization';
  const check = await trx
    .selectFrom('e2ee_recovery_provider_checks as check')
    .innerJoin('e2ee_recovery_providers as provider', 'provider.provider_id', 'check.provider_id')
    .select(['check.check_state', 'check.quorum_k', 'check.quorum_n'])
    .select([
      'check.evidence_sha256',
      'check.assertion_authority',
      'check.assertion_version',
      'check.assertion_nonce',
      'check.assertion_issued_at',
      'check.assertion_expires_at',
      'check.assertion_signature',
      'check.provider_id',
      'check.user_id',
      'check.submitted_by_user_id',
      'provider.provider_kind',
      'provider.identity_public_key'
    ])
    .where('check.record_id', '=', recordId)
    .where('check.user_id', '=', userId)
    .where('check.server_profile_id', '=', serverProfileId)
    .where('check.check_kind', '=', requiredCheckKind)
    .where('check.check_state', 'in', ['approved', 'warning_overridden'])
    .orderBy('check.created_at', 'desc')
    .executeTakeFirst();
  if (!check) {
    if (requiredCheckKind === 'enclave_attestation') {
      throw new Error('enclave_attestation provider check is required');
    }
    throw new Error('external_helper_authorization provider check is required');
  }
  if (String(check.provider_id) !== String(record.provider_id)) {
    throw new Error('provider check does not belong to the recovery record provider');
  }
  const assertionAuthority = String(check.assertion_authority);
  if (assertionAuthority === 'user_warning_override') {
    if (recoveryMode !== 'hardware_enclave') {
      throw new Error('warning override is only allowed for hardware-enclave attestation');
    }
    if (check.check_state !== 'warning_overridden') {
      throw new Error('user warning override must be a warning-overridden check');
    }
    if (String(check.user_id) !== userId || String(check.submitted_by_user_id) !== userId) {
      throw new Error('user warning override must be submitted by the recovering user');
    }
    if (
      check.assertion_version !== null ||
      check.assertion_nonce !== null ||
      check.assertion_issued_at !== null ||
      check.assertion_expires_at !== null ||
      check.assertion_signature !== null
    ) {
      throw new Error('user warning override must not carry a provider assertion');
    }
    return { recoveryMode, thresholdRequestId: null };
  }
  if (assertionAuthority !== 'external_provider') {
    throw new Error('provider check authority is not supported');
  }
  if (check.check_state !== 'approved') {
    throw new Error('provider assertion decision is not supported');
  }
  if (check.assertion_version !== RECOVERY_PROVIDER_ASSERTION_VERSION || !check.identity_public_key) {
    throw new Error('signed provider assertion is required');
  }
  recoveryProviderService.verifyAssertion({
    assertionVersion: String(check.assertion_version),
    providerId: String(check.provider_id),
    providerKind: String(check.provider_kind),
    checkKind: requiredCheckKind,
    serverProfileId,
    userId,
    recordId,
    recoveryGeneration: null,
    decision: String(check.check_state),
    quorumK: check.quorum_k === null ? null : Number(check.quorum_k),
    quorumN: check.quorum_n === null ? null : Number(check.quorum_n),
    evidenceSha256: encodeBase64Url(check.evidence_sha256),
    nonce: encodeBase64Url(check.assertion_nonce),
    issuedAt: isoTimestamp(check.assertion_issued_at, 'recoveryProviderCheck.assertionIssuedAt'),
    expiresAt: isoTimestamp(check.assertion_expires_at, 'recoveryProviderCheck.assertionExpiresAt'),
    signature: encodeBase64Url(check.assertion_signature)
  }, check.identity_public_key);
  return { recoveryMode, thresholdRequestId: null };
}

export async function requireRecoveryRetrievalGateSatisfied(trx, {
  recordId,
  userId,
  serverProfileId,
  recoveryLoginToken
}) {
  const record = await trx
    .selectFrom('e2ee_recovery_opaque_records')
    .select(['record_id', 'state', 'failure_policy'])
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .executeTakeFirst();
  if (!record) {
    throw new Error('recovery record was not found');
  }
  if (record.state !== 'active') {
    throw new Error('recovery record is not active');
  }
  await requireAttemptAllowed(trx, { recordId, userId, serverProfileId });
  await requireRecoveryAuthGateSatisfied(trx, {
    recordId,
    userId,
    serverProfileId,
    recoveryLoginToken
  });
  await requireRecoveryProviderCheckSatisfied(trx, { recordId, userId, serverProfileId });
}

export async function applyRejectedAttemptPolicy(trx, {
  recordId,
  userId,
  serverProfileId,
  failurePolicy,
  currentAttemptId = null
}) {
  // serialize every failure-accounting caller on one mechanism. Without
  // this lock N concurrent OPAQUE finishes all read the same pre-image rejection
  // count and none of them ever reaches maxAttempts.
  // Lock order is session row -> record row everywhere (see startRecoveryLogin).
  const lockedRecord = await trx
    .selectFrom('e2ee_recovery_opaque_records')
    .select(['record_id'])
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!lockedRecord) {
    throw new Error('recovery record was not found');
  }
  const policy = await trx
    .selectFrom('e2ee_recovery_allowed_failure_policies')
    .select(['max_attempts', 'backoff_seconds'])
    .where('failure_policy', '=', failurePolicy)
    .where('is_enabled', '=', true)
    .executeTakeFirst();
  if (!policy) {
    throw new Error('failurePolicy is not allowed by recovery policy');
  }
  const lastSuccess = await trx.selectFrom('e2ee_recovery_attempts')
    .select((eb) => eb.fn.max('created_at').as('created_at'))
    .where('record_id', '=', recordId).where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId)
    .where('attempt_kind', '=', 'opaque_login').where('result', '=', 'success')
    .executeTakeFirst();
  const rejectionCountRow = await trx
    .selectFrom('e2ee_recovery_attempts')
    .select((eb) => eb.fn.count('attempt_id').as('count'))
    .where('record_id', '=', recordId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where((eb) => eb.or([
      eb('result', '=', 'rejected'),
      eb.and([
        eb('result', '=', 'started'),
        eb('created_at', '<', new Date(Date.now() - RECOVERY_OPAQUE_LOGIN_SESSION_TTL_MS))
      ])
    ]))
    .$if(lastSuccess?.created_at != null, (qb) => qb.where('created_at', '>=', lastSuccess.created_at))
    .$if(currentAttemptId !== null, (qb) => qb.where('attempt_id', '<>', currentAttemptId))
    .executeTakeFirst();
  const failureCount = Number(rejectionCountRow?.count || 0) + 1;
  const maxAttempts = Number(policy.max_attempts);
  if (failureCount < maxAttempts) return { result: 'rejected', failureCount, lockedUntil: null };
  return { result: 'locked', failureCount, lockedUntil: new Date(Date.now() + Number(policy.backoff_seconds) * 1000) };
}

export async function incrementAuditCounter(trx, { userId, serverProfileId, columnName }) {
  await sql`
    INSERT INTO e2ee_recovery_audit_counters (
      audit_day,
      user_id,
      server_profile_id,
      ${sql.raw(columnName)}
    )
    VALUES (CURRENT_DATE, ${userId}, ${serverProfileId}, 1)
    ON CONFLICT (audit_day, user_id, server_profile_id)
    DO UPDATE SET
      ${sql.raw(columnName)} = e2ee_recovery_audit_counters.${sql.raw(columnName)} + 1,
      updated_at = ${new Date()}
  `.execute(trx);
}

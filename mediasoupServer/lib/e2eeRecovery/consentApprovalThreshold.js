import { db } from '../kyselyDb.js';
import { recoveryProviderService } from '../e2eeRecoveryProviderService.js';
import { isoTimestamp, normalizeDate } from '../serverDateTime.js';
import { createCodedError } from '../e2eeDeviceCredentialDb.js';
import {
  assertRecoveryPersistenceReady,
  normalizeBaseContract,
  lockForUpdate,
  requireString,
  requireUuid,
  requireEnum,
  requireSafeInteger,
  decodeSha256,
  decodeBase64Url,
  RECOVERY_ED25519_SIGNATURE_BYTES,
  RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES,
  SUBMIT_RECOVERY_CONSENT_FIELDS,
  CREATE_THRESHOLD_RECOVERY_REQUEST_FIELDS,
  SUBMIT_THRESHOLD_RECOVERY_APPROVAL_FIELDS,
  SUBMIT_RECOVERY_PROVIDER_CHECK_FIELDS,
  SUBMIT_RECOVERY_PROVIDER_WARNING_OVERRIDE_FIELDS,
  CONSENT_STATES,
  CONSENT_KINDS,
  ADMIN_APPROVAL_STATES,
  ACTIVE_RECOVERY_MODES
} from './contracts.js';
import { requireRecordProviderKeyPinIntact } from './providerCompat.js';
import {
  mapThresholdRecoveryRequest,
  mapThresholdRecoveryApproval,
  mapProviderCheck
} from './mappers.js';
import {
  insertRecoverySecurityNotice
} from './authGates.js';

export async function submitRecoveryConsent({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, SUBMIT_RECOVERY_CONSENT_FIELDS, 'e2eeSubmitRecoveryConsent data');
  const normalizedUserId = requireString(userId, 'userId');
  const consentId = requireUuid(data.consentId, 'consentId');
  const consentState = requireEnum(data.consentState, CONSENT_STATES, 'consentState');
  if (consentState === 'pending') {
    throw new Error('consentState must be accepted or rejected');
  }

  const consent = await db().transaction().execute(async (trx) => {
    const pendingConsent = await trx
      .selectFrom('e2ee_recovery_consents as consent')
      .innerJoin('e2ee_recovery_opaque_records as record', 'record.record_id', 'consent.record_id')
      .select(['consent.consent_id', 'consent.consent_kind'])
      .where('consent.consent_id', '=', consentId)
      .where('consent.user_id', '=', normalizedUserId)
      .where('consent.consent_state', '=', 'pending')
      .where('record.server_profile_id', '=', base.serverProfileId)
      // Lock the pending consent before recording its decision.
      .$call((query) => lockForUpdate(query, 'consent'))
      .executeTakeFirst();
    if (!pendingConsent) {
      throw new Error('pending recovery consent was not found');
    }
    if (!CONSENT_KINDS.has(String(pendingConsent.consent_kind))) {
      throw new Error('recovery consent kind is not supported');
    }
    return await trx
      .updateTable('e2ee_recovery_consents')
      .set({
        consent_state: consentState,
        decided_at: new Date()
      })
      .where('consent_id', '=', pendingConsent.consent_id)
      .returningAll()
      .executeTakeFirstOrThrow();
  });

  return {
    serverProfileId: base.serverProfileId,
    consent: {
      consentId: String(consent.consent_id),
      recordId: String(consent.record_id),
      consentKind: String(consent.consent_kind),
      oldValue: String(consent.old_value),
      newValue: String(consent.new_value),
      consentState: String(consent.consent_state),
      createdAt: isoTimestamp(consent.created_at, 'recoveryConsent.createdAt'),
      decidedAt: isoTimestamp(consent.decided_at, 'recoveryConsent.decidedAt')
    }
  };
}

export async function createThresholdRecoveryRequest({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    CREATE_THRESHOLD_RECOVERY_REQUEST_FIELDS,
    'e2eeCreateThresholdRecoveryRequest data'
  );
  const normalizedUserId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const requestedApprovalTtlHours = requireSafeInteger(
    data.requestedApprovalTtlHours,
    'requestedApprovalTtlHours',
    { min: 1, max: 168 }
  );

  const request = await db().transaction().execute(async (trx) => {
    const ttlOption = await trx
      .selectFrom('e2ee_recovery_threshold_approval_ttl_options')
      .select(['ttl_hours'])
      .where('ttl_hours', '=', requestedApprovalTtlHours)
      .where('is_enabled', '=', true)
      .executeTakeFirst();
    if (!ttlOption) {
      throw new Error('requestedApprovalTtlHours is not allowed by recovery policy');
    }
    const record = await trx
      .selectFrom('e2ee_recovery_opaque_records')
      .select(['record_id', 'recovery_mode', 'state'])
      .where('record_id', '=', recordId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!record) {
      throw new Error('recovery record was not found');
    }
    if (record.state !== 'active') {
      throw new Error('recovery record is not active');
    }
    if (record.recovery_mode !== 'threshold') {
      throw new Error('threshold recovery request requires a threshold recovery record');
    }
    const latest = await trx
      .selectFrom('e2ee_recovery_backups')
      .select(['recovery_generation'])
      .where('record_id', '=', recordId)
      .where('retention_state', '=', 'latest')
      .executeTakeFirst();
    if (!latest) {
      throw new Error('threshold recovery request requires a latest backup');
    }
    // Expire stale pending and approved requests before allocating another request for this generation.
    await trx
      .updateTable('e2ee_recovery_threshold_requests')
      .set({ request_state: 'expired' })
      .where('record_id', '=', recordId)
      .where('request_state', 'in', ['pending', 'approved'])
      .where('expires_at', '<=', new Date())
      .execute();
    const inserted = await trx
      .insertInto('e2ee_recovery_threshold_requests')
      .values({
        record_id: recordId,
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        recovery_generation: Number(latest.recovery_generation),
        requested_approval_ttl_hours: requestedApprovalTtlHours,
        request_state: 'pending',
        expires_at: new Date(Date.now() + (requestedApprovalTtlHours * 60 * 60 * 1000))
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await insertRecoverySecurityNotice(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      recordId,
      noticeKind: 'threshold_approval',
      visibleNotice: 'Threshold recovery approval was requested.',
      encryptedNoticeRef: `threshold-request:${inserted.request_id}`
    });
    return inserted;
  });

  return {
    serverProfileId: base.serverProfileId,
    thresholdRequest: mapThresholdRecoveryRequest(request)
  };
}

export async function submitThresholdRecoveryApproval({ adminUserId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    SUBMIT_THRESHOLD_RECOVERY_APPROVAL_FIELDS,
    'e2eeSubmitThresholdRecoveryApproval data'
  );
  const normalizedAdminUserId = requireString(adminUserId, 'adminUserId');
  const requestId = requireUuid(data.requestId, 'requestId');
  const approvalState = requireEnum(data.approvalState, ADMIN_APPROVAL_STATES, 'approvalState');

  const result = await db().transaction().execute(async (trx) => {
    const record = await trx
      .selectFrom('e2ee_recovery_opaque_records as record')
      .innerJoin('e2ee_recovery_threshold_requests as request', 'request.record_id', 'record.record_id')
      .select(['record.record_id', 'record.threshold_k'])
      .where('request.request_id', '=', requestId)
      .where('request.server_profile_id', '=', base.serverProfileId)
      .where('record.server_profile_id', '=', base.serverProfileId)
      .$call((query) => lockForUpdate(query, 'record'))
      .executeTakeFirst();
    const request = await trx
      .selectFrom('e2ee_recovery_threshold_requests')
      .selectAll()
      .where('request_id', '=', requestId)
      .where('record_id', '=', record ? record.record_id : null)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('request_state', 'in', ['pending', 'approved'])
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!request) {
      throw createCodedError('E2EE_RECOVERY_THRESHOLD_REQUEST_NOT_FOUND', 'threshold recovery request was not found');
    }
    if (normalizeDate(request.expires_at, 'thresholdRecoveryRequest.expiresAt').getTime() <= Date.now()) {
      await trx
        .updateTable('e2ee_recovery_threshold_requests')
        .set({ request_state: 'expired' })
        .where('request_id', '=', requestId)
        .execute();
      throw new Error('threshold recovery request is expired');
    }
    if (String(request.user_id) === normalizedAdminUserId) {
      throw new Error('recovering user cannot approve their own threshold recovery');
    }
    await trx
      .updateTable('e2ee_recovery_threshold_approvals')
      .set({
        approval_state: 'revoked',
        revoked_at: new Date()
      })
      .where('request_id', '=', requestId)
      .where('approved_by_user_id', '=', normalizedAdminUserId)
      .where('approval_state', '=', 'approved')
      .where('consumed_at', 'is', null)
      .execute();
    const inserted = await trx
      .insertInto('e2ee_recovery_threshold_approvals')
      .values({
        request_id: requestId,
        record_id: request.record_id,
        user_id: String(request.user_id),
        server_profile_id: base.serverProfileId,
        approved_by_user_id: normalizedAdminUserId,
        approval_state: approvalState,
        expires_at: request.expires_at,
        revoked_at: approvalState === 'revoked' ? new Date() : null
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const approvals = await trx
      .selectFrom('e2ee_recovery_threshold_approvals')
      .select(['approved_by_user_id'])
      .where('request_id', '=', requestId)
      .where('approval_state', '=', 'approved')
      .where('expires_at', '>', new Date())
      .where('consumed_at', 'is', null)
      .execute();
    const distinctApprovers = new Set(approvals.map((approval) => String(approval.approved_by_user_id)));
    distinctApprovers.delete(String(request.user_id));
    if (approvalState === 'approved' && record.threshold_k !== null && distinctApprovers.size >= Number(record.threshold_k)) {
      await trx
        .updateTable('e2ee_recovery_threshold_requests')
        .set({ request_state: 'approved' })
        .where('request_id', '=', requestId)
        .execute();
      request.request_state = 'approved';
    }
    await insertRecoverySecurityNotice(trx, {
      userId: String(request.user_id),
      serverProfileId: base.serverProfileId,
      recordId: String(request.record_id),
      noticeKind: 'threshold_approval',
      visibleNotice: 'Threshold recovery approval changed.',
      encryptedNoticeRef: `threshold-approval:${inserted.approval_id}`
    });
    return { request, approval: inserted };
  });

  return {
    serverProfileId: base.serverProfileId,
    thresholdRequest: mapThresholdRecoveryRequest(result.request),
    thresholdApproval: mapThresholdRecoveryApproval(result.approval)
  };
}

export async function submitRecoveryProviderCheck({ adminUserId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    SUBMIT_RECOVERY_PROVIDER_CHECK_FIELDS,
    'e2eeSubmitRecoveryProviderCheck data'
  );
  const normalizedAdminUserId = requireString(adminUserId, 'adminUserId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const assertion = recoveryProviderService.normalizeExternalAssertion(data.providerAssertion);
  const checkKind = assertion.checkKind;
  const evidenceSha256 = decodeSha256('evidenceSha256', assertion.evidenceSha256);

  const providerCheck = await db().transaction().execute(async (trx) => {
    const record = await trx
      .selectFrom('e2ee_recovery_opaque_records')
      .select([
        'record_id',
        'user_id',
        'provider_id',
        'provider_key_fingerprint_sha256',
        'recovery_mode',
        'state'
      ])
      .where('record_id', '=', recordId)
      .where('server_profile_id', '=', base.serverProfileId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!record) {
      throw new Error('recovery record was not found');
    }
    if (record.state !== 'active') {
      throw new Error('recovery record is not active');
    }
    const recoveryMode = requireEnum(record.recovery_mode, ACTIVE_RECOVERY_MODES, 'recoveryMode');
    // Threshold recovery requires administrator quorum.
    const expectedCheckKind = recoveryMode === 'hardware_enclave'
      ? 'enclave_attestation'
      : recoveryMode === 'external_helper'
        ? 'external_helper_authorization'
        : null;
    if (expectedCheckKind === null || checkKind !== expectedCheckKind) {
      throw new Error('provider check kind does not match recovery mode');
    }
    if (record.provider_id === null) {
      throw new Error('provider check requires a recovery provider');
    }
    await requireRecordProviderKeyPinIntact(trx, record);
    const provider = await trx
      .selectFrom('e2ee_recovery_providers')
      .select(['provider_id', 'provider_kind', 'identity_public_key'])
      .where('provider_id', '=', record.provider_id)
      .where('is_enabled', '=', true)
      .executeTakeFirst();
    if (!provider) {
      throw new Error('recovery provider was not found');
    }
    if (assertion.providerId !== String(record.provider_id)) {
      throw new Error('provider assertion provider does not match the recovery record');
    }
    if (assertion.providerKind !== String(provider.provider_kind)) {
      throw new Error('provider assertion kind does not match the recovery provider');
    }
    if (
      assertion.serverProfileId !== base.serverProfileId ||
      assertion.userId !== String(record.user_id) ||
      assertion.recordId !== recordId
    ) {
      throw new Error('provider assertion does not match the recovery record');
    }
    if (assertion.recoveryGeneration !== null) {
      throw new Error('provider assertion recovery generation must be null');
    }
    recoveryProviderService.verifyAssertion(assertion, provider.identity_public_key);
    const replayed = await trx
      .selectFrom('e2ee_recovery_provider_checks')
      .select(['provider_check_id'])
      .where('provider_id', '=', record.provider_id)
      .where('assertion_nonce', '=', decodeBase64Url('assertionNonce', assertion.nonce, {
        minBytes: RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES,
        maxBytes: RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES
      }))
      .executeTakeFirst();
    if (replayed) {
      throw new Error('provider assertion nonce was already used');
    }
    await trx
      .updateTable('e2ee_recovery_provider_checks')
      .set({ check_state: 'rejected' })
      .where('record_id', '=', recordId)
      .where('check_kind', '=', checkKind)
      .where('check_state', 'in', ['approved', 'warning_overridden'])
      .execute();
    const inserted = await trx
      .insertInto('e2ee_recovery_provider_checks')
      .values({
        record_id: recordId,
        user_id: String(record.user_id),
        server_profile_id: base.serverProfileId,
        provider_id: record.provider_id,
        submitted_by_user_id: normalizedAdminUserId,
        check_kind: checkKind,
        check_state: assertion.decision,
        quorum_k: assertion.quorumK,
        quorum_n: assertion.quorumN,
        evidence_sha256: evidenceSha256,
        assertion_authority: 'external_provider',
        assertion_version: assertion.assertionVersion,
        assertion_nonce: decodeBase64Url('assertionNonce', assertion.nonce, {
          minBytes: RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES,
          maxBytes: RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES
        }),
        assertion_issued_at: new Date(assertion.issuedAt),
        assertion_expires_at: new Date(assertion.expiresAt),
        assertion_signature: decodeBase64Url('assertionSignature', assertion.signature, {
          minBytes: RECOVERY_ED25519_SIGNATURE_BYTES,
          maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES
        })
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return {
      ...inserted,
      provider_kind: assertion.providerKind,
      recovery_generation: null
    };
  });

  return {
    serverProfileId: base.serverProfileId,
    providerCheck: mapProviderCheck(providerCheck)
  };
}

export async function submitRecoveryProviderWarningOverride({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    SUBMIT_RECOVERY_PROVIDER_WARNING_OVERRIDE_FIELDS,
    'e2eeSubmitRecoveryProviderWarningOverride data'
  );
  const normalizedUserId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const evidenceSha256 = decodeSha256('evidenceSha256', data.evidenceSha256);

  const providerCheck = await db().transaction().execute(async (trx) => {
    const record = await trx
      .selectFrom('e2ee_recovery_opaque_records')
      .select(['record_id', 'user_id', 'provider_id', 'recovery_mode', 'state'])
      .where('record_id', '=', recordId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!record) {
      throw new Error('recovery record was not found');
    }
    if (record.state !== 'active') {
      throw new Error('recovery record is not active');
    }
    if (record.recovery_mode !== 'hardware_enclave') {
      throw new Error('warning override is only allowed for hardware-enclave recovery');
    }
    if (record.provider_id === null) {
      throw new Error('hardware-enclave recovery provider is required');
    }
    const provider = await trx
      .selectFrom('e2ee_recovery_providers')
      .select(['provider_id', 'provider_kind'])
      .where('provider_id', '=', record.provider_id)
      .where('is_enabled', '=', true)
      .executeTakeFirst();
    if (!provider) {
      throw new Error('recovery provider was not found');
    }
    await trx
      .updateTable('e2ee_recovery_provider_checks')
      .set({ check_state: 'rejected' })
      .where('record_id', '=', recordId)
      .where('check_kind', '=', 'enclave_attestation')
      .where('check_state', 'in', ['approved', 'warning_overridden'])
      .execute();
    const inserted = await trx
      .insertInto('e2ee_recovery_provider_checks')
      .values({
        record_id: recordId,
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        provider_id: record.provider_id,
        submitted_by_user_id: normalizedUserId,
        check_kind: 'enclave_attestation',
        check_state: 'warning_overridden',
        quorum_k: null,
        quorum_n: null,
        evidence_sha256: evidenceSha256,
        assertion_authority: 'user_warning_override',
        assertion_version: null,
        assertion_nonce: null,
        assertion_issued_at: null,
        assertion_expires_at: null,
        assertion_signature: null
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return {
      ...inserted,
      provider_kind: String(provider.provider_kind),
      recovery_generation: null
    };
  });

  return {
    serverProfileId: base.serverProfileId,
    providerCheck: mapProviderCheck(providerCheck)
  };
}

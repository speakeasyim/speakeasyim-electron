import crypto from 'crypto';
import { createRequire } from 'module';
import { db } from '../kyselyDb.js';
import { readDatabaseBoolean } from '../databaseBoolean.js';
import {
  assertRecoveryPersistenceReady,
  normalizeBaseContract,
  requireString,
  requireUuid,
  requireWasmBase64Url,
  opaqueBinaryLimits,
  opaqueCredentialIdentifierLimits,
  lockForUpdate,
  decodeBase64Url,
  encodeBase64Url,
  E2EE_RECOVERY_PROTOCOL,
  DUMMY_RECOVERY_FAILURE_POLICY,
  RECOVERY_LOGIN_TOKEN_PURPOSE,
  RECOVERY_OPAQUE_LOGIN_SESSION_TTL_MS,
  RECOVERY_SECRET_LOGIN_WINDOW_MS,
  GET_RECOVERY_METADATA_FIELDS,
  START_RECOVERY_REGISTRATION_FIELDS,
  FINISH_RECOVERY_REGISTRATION_FIELDS,
  START_RECOVERY_LOGIN_FIELDS,
  FINISH_RECOVERY_LOGIN_FIELDS,
  OFFERED_RECOVERY_MODES,
  recoveryModeForProviderKind
} from './contracts.js';
import {
  mapProvider,
  mapOpaqueRecord,
  mapBackupMetadata,
  mapConsentRequirement,
  mapThresholdRecoveryRequest,
  mapSecurityNotice
} from './mappers.js';
import {
  getEffectivePolicy,
  selectAllowedValues,
  selectSecretPolicies,
  selectFailurePolicies,
  selectThresholdApprovalTtlHoursOptions
} from './policyReferenceData.js';
import {
  normalizeRecoveryChoices,
  assertRecoveryChoicesAllowed,
  requireOfferedRecoveryMode,
  resolvePinnedProviderKeyFingerprint
} from './providerCompat.js';
import { requireEligibleE2eeDevice } from '../e2eeDeviceCredentialDb.js';
import {
  readRecoveryAttemptBackoff,
  recoveryAttemptBackoffError,
  applyRejectedAttemptPolicy,
  hashRecoveryLoginToken,
  incrementAuditCounter,
  insertRecoverySecurityNotice
} from './authGates.js';
import { beginRecoveryKeyReplacement, lockStartedRecoveryKeyReplacement, markRecoveryKeyReplacementRegistered } from './keyReplacement.js';
import { listRunningHistoryRestores } from './historyBackup.js';

const require = createRequire(import.meta.url);
const recoveryWasm = require('../e2ee/wasm/speakeasy_e2ee_mls.js');

function callRecoveryWasm(methodName, payload) {
  const method = recoveryWasm?.[methodName];
  if (typeof method !== 'function') {
    throw new Error(`recovery OPAQUE WASM method is unavailable: ${methodName}`);
  }
  try {
    return method(payload);
  } catch (error) {
    if (error && typeof error === 'object' && typeof error.message === 'string') {
      throw new Error(error.message);
    }
    throw new Error('OPAQUE recovery protocol operation failed');
  }
}

function recoveryCeremonyActiveError() {
  const error = new Error('an E2EE recovery ceremony is already active for this account');
  error.code = 'E2EE_RECOVERY_CEREMONY_ALREADY_ACTIVE';
  return error;
}

export async function lockRecoveryOpaqueAdmission(trx, { userId, serverProfileId }) {
  await trx
    .insertInto('e2ee_recovery_opaque_admission_locks')
    .values({ user_id: userId, server_profile_id: serverProfileId })
    .onConflict((conflict) => conflict.columns(['user_id', 'server_profile_id']).doNothing())
    .execute();
  await trx
    .selectFrom('e2ee_recovery_opaque_admission_locks')
    .select(['user_id'])
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .$call(lockForUpdate)
    .executeTakeFirstOrThrow();
}

export async function getRecoveryMetadata({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, GET_RECOVERY_METADATA_FIELDS, 'e2eeGetRecoveryMetadata data');
  const normalizedUserId = requireString(userId, 'userId');

  return await db().transaction().execute(async (trx) => {
    const policy = await getEffectivePolicy(trx, normalizedUserId);
    const providers = await trx
      .selectFrom('e2ee_recovery_providers')
      .selectAll()
      .where('is_enabled', '=', true)
      .orderBy('provider_slug', 'asc')
      .execute();
    const records = await trx
      .selectFrom('e2ee_recovery_opaque_records')
      .selectAll()
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('state', '=', 'active')
      .orderBy('created_at', 'desc')
      .execute();
    const latestBackup = await trx
      .selectFrom('e2ee_recovery_backups as backup')
      .innerJoin('e2ee_recovery_opaque_records as record', 'record.record_id', 'backup.record_id')
      .selectAll('backup')
      .where('backup.user_id', '=', normalizedUserId)
      .where('backup.server_profile_id', '=', base.serverProfileId)
      .where('backup.retention_state', '=', 'latest')
      .where('record.state', '=', 'active')
      .orderBy('backup.created_at', 'desc')
      .executeTakeFirst();
    const consentRequirements = await trx
      .selectFrom('e2ee_recovery_consents as consent')
      .innerJoin('e2ee_recovery_opaque_records as record', 'record.record_id', 'consent.record_id')
      .select([
        'consent.consent_id',
        'consent.record_id',
        'consent.consent_kind',
        'consent.old_value',
        'consent.new_value',
        'consent.consent_state',
        'consent.created_at',
        'consent.decided_at'
      ])
      .where('consent.user_id', '=', normalizedUserId)
      .where('record.server_profile_id', '=', base.serverProfileId)
      .where('record.state', '=', 'active')
      .where('consent.consent_state', 'in', ['pending', 'rejected'])
      .orderBy('consent.created_at', 'desc')
      .execute();
    const thresholdRequests = await trx
      .selectFrom('e2ee_recovery_threshold_requests')
      .selectAll()
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('request_state', 'in', ['pending', 'approved'])
      .orderBy('created_at', 'desc')
      .execute();
    const securityNotices = await trx
      .selectFrom('e2ee_recovery_security_notices')
      .selectAll()
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute();
    const activeRoot = await trx
      .selectFrom('e2ee_user_identity_roots')
      .select(['generation', 'escrow_blob_id'])
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('is_active', '=', true)
      .executeTakeFirst();
    const activeEscrow = activeRoot?.escrow_blob_id
      ? await trx
        .selectFrom('e2ee_root_escrow_blobs')
        .select(['id'])
        .where('id', '=', activeRoot.escrow_blob_id)
        .where('user_id', '=', normalizedUserId)
        .where('root_generation', '=', Number(activeRoot.generation))
        .where('rotated_out_at', 'is', null)
        .executeTakeFirst()
      : null;
    const historyRestores = await listRunningHistoryRestores(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId
    });

    return {
      serverProfileId: base.serverProfileId,
      recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
      policy,
      allowedModes: await selectAllowedValues(trx, 'e2ee_recovery_allowed_modes', 'mode'),
      allowedProviderTrust: await selectAllowedValues(trx, 'e2ee_recovery_allowed_provider_trust', 'provider_trust'),
      allowedSecretKinds: await selectAllowedValues(trx, 'e2ee_recovery_allowed_secret_kinds', 'secret_kind'),
      secretPolicies: await selectSecretPolicies(trx),
      allowedFailurePolicies: await selectAllowedValues(trx, 'e2ee_recovery_allowed_failure_policies', 'failure_policy'),
      failurePolicies: await selectFailurePolicies(trx),
      thresholdApprovalTtlHoursOptions: await selectThresholdApprovalTtlHoursOptions(trx),
      allowedAuthGates: await selectAllowedValues(trx, 'e2ee_recovery_allowed_auth_gates', 'auth_gate'),
      allowedIdentityKeyModes: await selectAllowedValues(trx, 'e2ee_recovery_allowed_identity_key_modes', 'identity_key_mode'),
      allowedRotationAccessBehaviors: await selectAllowedValues(trx, 'e2ee_recovery_allowed_rotation_access', 'rotation_access_behavior'),
      providers: providers.filter((provider) => OFFERED_RECOVERY_MODES.has(recoveryModeForProviderKind(String(provider.provider_kind)))).map(mapProvider),
      records: records.map(mapOpaqueRecord),
      latestBackup: latestBackup ? mapBackupMetadata(latestBackup) : null,
      consentRequirements: consentRequirements.map(mapConsentRequirement),
      thresholdRequests: thresholdRequests.map(mapThresholdRecoveryRequest),
      rootEscrowStatus: activeRoot
        ? {
          serverProfileId: base.serverProfileId,
          rootGeneration: Number(activeRoot.generation),
          hasActiveEscrowBlob: Boolean(activeEscrow)
        }
        : null,
      securityNotices: securityNotices.map(mapSecurityNotice),
      historyRestores
    };
  });
}

export async function startRecoveryRegistration({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    START_RECOVERY_REGISTRATION_FIELDS,
    'e2eeStartRecoveryRegistration data'
  );
  const normalizedUserId = requireString(userId, 'userId');
  const choices = normalizeRecoveryChoices(data);
  const registrationRequest = requireWasmBase64Url(
    data.registrationRequest,
    'registrationRequest',
    opaqueBinaryLimits('registrationRequest')
  );
  const opaqueCredentialIdentifier = requireWasmBase64Url(
    data.opaqueCredentialIdentifier,
    'opaqueCredentialIdentifier',
    opaqueCredentialIdentifierLimits()
  );
  const setupDeviceId = requireUuid(data.setupDeviceId, 'setupDeviceId');
  const result = await db().transaction().execute(async (trx) => {
    await lockRecoveryOpaqueAdmission(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId
    });
    await requireEligibleE2eeDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId: normalizedUserId,
      deviceId: setupDeviceId,
      purpose: 'recovery setup'
    });
    await assertRecoveryChoicesAllowed(trx, choices, normalizedUserId);
    await settleOutstandingRecoveryLoginSessions(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId
    });
    await trx
      .deleteFrom('e2ee_recovery_opaque_registration_sessions')
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('expires_at', '<=', new Date())
      .execute();
    const activeRegistration = await trx
      .selectFrom('e2ee_recovery_opaque_registration_sessions')
      .select(['registration_session_id'])
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .executeTakeFirst();
    if (activeRegistration) {
      throw recoveryCeremonyActiveError();
    }
    const serverSetup = callRecoveryWasm('recoveryOpaqueCreateServerSetup', {});
    const serverStart = callRecoveryWasm('recoveryOpaqueServerStartRegistration', {
      serverSetup: serverSetup.serverSetup,
      registrationRequest,
      opaqueCredentialIdentifier
    });
    const registrationResponse = requireWasmBase64Url(
      serverStart.registrationResponse,
      'registrationResponse',
      opaqueBinaryLimits('registrationResponse')
    );
    const opaqueServerPublicKey = requireWasmBase64Url(
      serverSetup.serverPublicKey,
      'opaqueServerPublicKey',
      opaqueBinaryLimits('opaqueServerPublicKey')
    );
    const inserted = await trx
      .insertInto('e2ee_recovery_opaque_registration_sessions')
      .values({
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        recovery_mode: choices.recoveryMode,
        provider_id: choices.providerId,
        provider_trust: choices.providerTrust,
        secret_kind: choices.secretKind,
        failure_policy: choices.failurePolicy,
        auth_gate: choices.authGate,
        identity_key_mode: choices.identityKeyMode,
        rotation_access_behavior: choices.rotationAccessBehavior,
        backup_quota_bytes: choices.backupQuotaBytes,
        opaque_server_setup: decodeBase64Url('serverSetup', serverSetup.serverSetup, opaqueBinaryLimits('serverSetup')),
        opaque_server_public_key: decodeBase64Url(
          'opaqueServerPublicKey',
          opaqueServerPublicKey,
          opaqueBinaryLimits('opaqueServerPublicKey')
        ),
        opaque_credential_identifier: decodeBase64Url(
          'opaqueCredentialIdentifier',
          opaqueCredentialIdentifier,
          opaqueCredentialIdentifierLimits()
        ),
        registration_request: decodeBase64Url(
          'registrationRequest',
          registrationRequest,
          opaqueBinaryLimits('registrationRequest')
        ),
        registration_response: decodeBase64Url(
          'registrationResponse',
          registrationResponse,
          opaqueBinaryLimits('registrationResponse')
        ),
        setup_device_id: setupDeviceId,
        expires_at: new Date(Date.now() + 15 * 60 * 1000)
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await beginRecoveryKeyReplacement(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      registrationSessionId: String(inserted.registration_session_id),
      setupDeviceId
    });
    await incrementAuditCounter(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      columnName: 'recovery_attempt_count'
    });
    return { session: inserted, registrationResponse, opaqueServerPublicKey };
  });

  return {
    serverProfileId: base.serverProfileId,
    registrationSessionId: String(result.session.registration_session_id),
    registrationResponse: result.registrationResponse,
    opaqueServerPublicKey: result.opaqueServerPublicKey,
    opaqueCredentialIdentifier
  };
}

export async function finishRecoveryRegistration({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    FINISH_RECOVERY_REGISTRATION_FIELDS,
    'e2eeFinishRecoveryRegistration data'
  );
  const normalizedUserId = requireString(userId, 'userId');
  const registrationSessionId = requireUuid(data.registrationSessionId, 'registrationSessionId');
  const registrationUpload = requireWasmBase64Url(
    data.registrationUpload,
    'registrationUpload',
    opaqueBinaryLimits('registrationUpload')
  );
  const serverFinish = callRecoveryWasm('recoveryOpaqueServerFinishRegistration', {
    registrationUpload
  });
  const opaqueRecord = decodeBase64Url(
    'opaqueRecord',
    serverFinish.opaqueRecord,
    opaqueBinaryLimits('opaqueRecord')
  );

  const requestDigest = crypto.createHash('sha256').update(JSON.stringify({ ...base, registrationSessionId, registrationUpload })).digest('base64url');
  const record = await db().transaction().execute(async (trx) => {
    await lockRecoveryOpaqueAdmission(trx, { userId: normalizedUserId, serverProfileId: base.serverProfileId });
    const receipt = await trx.selectFrom('e2ee_recovery_registration_receipts').selectAll()
      .where('user_id', '=', normalizedUserId).where('server_profile_id', '=', base.serverProfileId)
      .where('registration_session_id', '=', registrationSessionId).executeTakeFirst();
    if (receipt) {
      if (receipt.request_digest !== requestDigest) {
        const error = new Error('Recovery registration replay does not match the committed request');
        error.code = 'E2EE_RECOVERY_REGISTRATION_CONFLICT';
        throw error;
      }
      return JSON.parse(receipt.record_json);
    }
    const replacement = await lockStartedRecoveryKeyReplacement(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      registrationSessionId
    });
    const session = await trx
      .selectFrom('e2ee_recovery_opaque_registration_sessions')
      .selectAll()
      .where('registration_session_id', '=', registrationSessionId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('expires_at', '>', new Date())
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!session) {
      const error = new Error('Recovery setup expired before it was submitted. Enter your recovery secret and choose Set Up again.');
      error.code = 'recovery_registration_expired';
      throw error;
    }
    requireOfferedRecoveryMode(String(session.recovery_mode));
    await requireEligibleE2eeDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId: normalizedUserId,
      deviceId: String(session.setup_device_id),
      purpose: 'recovery setup'
    });
    // pin the provider's identity-key fingerprint into the record at
    // creation, so a later provider key rotation fails every gate closed.
    const providerKeyFingerprintSha256 = await resolvePinnedProviderKeyFingerprint(
      trx,
      session.provider_id === null ? null : String(session.provider_id)
    );
    const inserted = await trx
      .insertInto('e2ee_recovery_opaque_records')
      .values({
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        recovery_mode: session.recovery_mode,
        provider_id: session.provider_id,
        provider_trust: session.provider_trust,
        provider_key_fingerprint_sha256: providerKeyFingerprintSha256,
        secret_kind: session.secret_kind,
        failure_policy: session.failure_policy,
        auth_gate: session.auth_gate,
        identity_key_mode: session.identity_key_mode,
        rotation_access_behavior: session.rotation_access_behavior,
        backup_quota_bytes: session.backup_quota_bytes,
        opaque_record: opaqueRecord,
        opaque_server_public_key: session.opaque_server_public_key,
        opaque_credential_identifier: session.opaque_credential_identifier,
        setup_device_id: session.setup_device_id
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('e2ee_recovery_opaque_server_setups')
      .values({
        record_id: inserted.record_id,
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        opaque_server_setup: session.opaque_server_setup
      })
      .execute();
    await markRecoveryKeyReplacementRegistered(trx, {
      replacementId: replacement.replacement_id,
      recordId: String(inserted.record_id)
    });
    const mappedRecord = mapOpaqueRecord(inserted);
    await trx.insertInto('e2ee_recovery_registration_receipts').values({ user_id: normalizedUserId,
      server_profile_id: base.serverProfileId, registration_session_id: registrationSessionId,
      request_digest: requestDigest, record_id: inserted.record_id, record_json: JSON.stringify(mappedRecord) }).execute();
    await trx
      .deleteFrom('e2ee_recovery_opaque_registration_sessions')
      .where('registration_session_id', '=', registrationSessionId)
      .execute();
    await incrementAuditCounter(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      columnName: 'setup_count'
    });
    await insertRecoverySecurityNotice(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      recordId: String(inserted.record_id),
      noticeKind: 'recovery_setup',
      visibleNotice: 'Recovery setup is incomplete. Finish uploading your backup.',
      encryptedNoticeRef: `recovery-setup:${inserted.record_id}`
    });
    return mappedRecord;
  });

  return {
    serverProfileId: base.serverProfileId,
    record
  };
}

// Settle outstanding login sessions through the same attempt accounting as rejected finalizations.
async function settleOutstandingRecoveryLoginSessions(trx, {
  userId,
  serverProfileId,
  expiresAtOrBefore = null
}) {
  let query = trx
    .selectFrom('e2ee_recovery_opaque_login_sessions')
    .select(['login_session_id', 'record_id', 'attempt_id', 'failure_policy'])
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId);
  if (expiresAtOrBefore !== null) {
    query = query.where('expires_at', '<=', expiresAtOrBefore);
  }
  const outstanding = await query
    .orderBy('created_at', 'asc')
    .orderBy('login_session_id', 'asc')
    .$call(lockForUpdate)
    .execute();
  for (const session of outstanding) {
    const sessionRecordId = session.record_id === null ? null : String(session.record_id);
    const attemptId = session.attempt_id === null ? null : String(session.attempt_id);
    const policyResult = sessionRecordId === null
      ? {
          result: 'rejected',
          failureCount: 1,
          lockedUntil: null
        }
      : await applyRejectedAttemptPolicy(trx, {
          recordId: sessionRecordId,
          userId,
          serverProfileId,
          failurePolicy: String(session.failure_policy),
          currentAttemptId: attemptId
        });
    await trx
      .deleteFrom('e2ee_recovery_opaque_login_sessions')
      .where('login_session_id', '=', session.login_session_id)
      .execute();
    if (attemptId !== null) {
      await trx
        .updateTable('e2ee_recovery_attempts')
        .set({
          result: policyResult.result,
          failure_count: policyResult.failureCount,
          locked_until: policyResult.lockedUntil
        })
        .where('attempt_id', '=', attemptId)
        .execute();
    }
  }
  return outstanding.length;
}

export async function settleExpiredRecoveryOpaqueSessions({ now = new Date() } = {}) {
  const cutoff = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(cutoff.getTime())) {
    throw new TypeError('recovery OPAQUE settlement cutoff must be a valid date');
  }
  const deletedRegistrations = await db()
    .deleteFrom('e2ee_recovery_opaque_registration_sessions')
    .where('expires_at', '<=', cutoff)
    .executeTakeFirst();
  const expiredProfiles = await db()
    .selectFrom('e2ee_recovery_opaque_login_sessions')
    .select(['user_id', 'server_profile_id'])
    .where('expires_at', '<=', cutoff)
    .groupBy(['user_id', 'server_profile_id'])
    .orderBy('user_id', 'asc')
    .orderBy('server_profile_id', 'asc')
    .execute();
  let settledLoginCount = 0;
  for (const profile of expiredProfiles) {
    settledLoginCount += await db().transaction().execute(async (trx) => {
      await lockRecoveryOpaqueAdmission(trx, {
        userId: String(profile.user_id),
        serverProfileId: String(profile.server_profile_id)
      });
      return settleOutstandingRecoveryLoginSessions(trx, {
        userId: String(profile.user_id),
        serverProfileId: String(profile.server_profile_id),
        expiresAtOrBefore: cutoff
      });
    });
  }
  return {
    deletedRegistrationCount: Number(deletedRegistrations.numDeletedRows || 0),
    settledLoginCount
  };
}

export async function startRecoveryLogin({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    START_RECOVERY_LOGIN_FIELDS,
    'e2eeStartRecoveryLogin data'
  );
  const normalizedUserId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const credentialRequest = requireWasmBase64Url(
    data.credentialRequest,
    'credentialRequest',
    opaqueBinaryLimits('credentialRequest')
  );

  const outcome = await db().transaction().execute(async (trx) => {
    await lockRecoveryOpaqueAdmission(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId
    });
    await settleOutstandingRecoveryLoginSessions(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId
    });
    await trx
      .deleteFrom('e2ee_recovery_opaque_registration_sessions')
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('expires_at', '<=', new Date())
      .execute();
    const activeRegistration = await trx
      .selectFrom('e2ee_recovery_opaque_registration_sessions')
      .select(['registration_session_id'])
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .executeTakeFirst();
    if (activeRegistration) {
      throw recoveryCeremonyActiveError();
    }
    const record = await trx
      .selectFrom('e2ee_recovery_opaque_records as record')
      .innerJoin('e2ee_recovery_opaque_server_setups as setup', 'setup.record_id', 'record.record_id')
      .select([
        'record.record_id',
        'record.opaque_record',
        'record.opaque_credential_identifier',
        'setup.opaque_server_setup',
        'record.failure_policy'
      ])
      .where('record.record_id', '=', recordId)
      .where('record.user_id', '=', normalizedUserId)
      .where('record.server_profile_id', '=', base.serverProfileId)
      .where('record.state', '=', 'active')
      .$call(lockForUpdate)
      .executeTakeFirst();
    let serverStart;
    let failurePolicy = DUMMY_RECOVERY_FAILURE_POLICY;
    let storedRecordId = null;
    let isDummyMissingRecord = true;

    if (record) {
      const lockedUntil = await readRecoveryAttemptBackoff(trx, {
        recordId,
        userId: normalizedUserId,
        serverProfileId: base.serverProfileId
      });
      if (lockedUntil !== null) return { lockedUntil, response: null };
      failurePolicy = String(record.failure_policy);
      storedRecordId = recordId;
      isDummyMissingRecord = false;
      serverStart = callRecoveryWasm('recoveryOpaqueServerStartLogin', {
        serverSetup: encodeBase64Url(record.opaque_server_setup),
        opaqueRecord: encodeBase64Url(record.opaque_record),
        credentialRequest,
        opaqueCredentialIdentifier: encodeBase64Url(record.opaque_credential_identifier)
      });
    } else {
      const dummySecret = `speakeasy-missing-recovery-record:${base.serverProfileId}:${normalizedUserId}:${recordId}`;
      const dummyCredentialIdentifier = encodeBase64Url(crypto.randomBytes(32));
      const dummyServerSetup = callRecoveryWasm('recoveryOpaqueCreateServerSetup', {});
      const dummyClientRegistrationStart = callRecoveryWasm('startOpaqueRecoveryRegistration', {
        recoverySecret: dummySecret
      });
      const dummyRegistrationStart = callRecoveryWasm('recoveryOpaqueServerStartRegistration', {
        serverSetup: dummyServerSetup.serverSetup,
        registrationRequest: dummyClientRegistrationStart.registrationRequest,
        opaqueCredentialIdentifier: dummyCredentialIdentifier
      });
      const dummyClientRegistrationFinish = callRecoveryWasm('finishOpaqueRecoveryRegistration', {
        recoverySecret: dummySecret,
        clientRegistrationState: dummyClientRegistrationStart.clientRegistrationState,
        registrationResponse: dummyRegistrationStart.registrationResponse
      });
      const dummyRecord = callRecoveryWasm('recoveryOpaqueServerFinishRegistration', {
        registrationUpload: dummyClientRegistrationFinish.registrationUpload
      });
      serverStart = callRecoveryWasm('recoveryOpaqueServerStartLogin', {
        serverSetup: dummyServerSetup.serverSetup,
        opaqueRecord: dummyRecord.opaqueRecord,
        credentialRequest,
        opaqueCredentialIdentifier: dummyCredentialIdentifier
      });
    }
    const serverLoginState = requireWasmBase64Url(
      serverStart.serverLoginState,
      'serverLoginState',
      opaqueBinaryLimits('serverLoginState')
    );
    const credentialResponse = requireWasmBase64Url(
      serverStart.credentialResponse,
      'credentialResponse',
      opaqueBinaryLimits('credentialResponse')
    );
    const attempt = await trx
      .insertInto('e2ee_recovery_attempts')
      .values({
        record_id: storedRecordId,
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        attempt_kind: 'opaque_login',
        result: 'started',
        failure_policy: failurePolicy,
        failure_count: 0
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const inserted = await trx
      .insertInto('e2ee_recovery_opaque_login_sessions')
      .values({
        record_id: storedRecordId,
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        attempt_id: attempt.attempt_id,
        requested_record_id: recordId,
        failure_policy: failurePolicy,
        is_dummy_missing_record: isDummyMissingRecord,
        server_login_state: decodeBase64Url(
          'serverLoginState',
          serverLoginState,
          opaqueBinaryLimits('serverLoginState')
        ),
        credential_request: decodeBase64Url(
          'credentialRequest',
          credentialRequest,
          opaqueBinaryLimits('credentialRequest')
        ),
        credential_response: decodeBase64Url(
          'credentialResponse',
          credentialResponse,
          opaqueBinaryLimits('credentialResponse')
        ),
        expires_at: new Date(Date.now() + RECOVERY_OPAQUE_LOGIN_SESSION_TTL_MS)
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { lockedUntil: null, response: {
      serverProfileId: base.serverProfileId,
      recordId,
      loginSessionId: String(inserted.login_session_id),
      credentialResponse
    } };
  });
  if (outcome.lockedUntil !== null) throw recoveryAttemptBackoffError(outcome.lockedUntil);
  return outcome.response;
}

export async function finishRecoveryLogin({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    FINISH_RECOVERY_LOGIN_FIELDS,
    'e2eeFinishRecoveryLogin data'
  );
  const normalizedUserId = requireString(userId, 'userId');
  const loginSessionId = requireUuid(data.loginSessionId, 'loginSessionId');
  const credentialFinalization = requireWasmBase64Url(
    data.credentialFinalization,
    'credentialFinalization',
    opaqueBinaryLimits('credentialFinalization')
  );

  const result = await db().transaction().execute(async (trx) => {
    const session = await trx
      .selectFrom('e2ee_recovery_opaque_login_sessions as session')
      .leftJoin('e2ee_recovery_opaque_records as record', 'record.record_id', 'session.record_id')
      .select([
        'session.login_session_id',
        'session.record_id',
        'session.requested_record_id',
        'session.attempt_id',
        'session.failure_policy',
        'session.is_dummy_missing_record',
        'session.server_login_state',
        'record.state'
      ])
      .where('session.login_session_id', '=', loginSessionId)
      .where('session.user_id', '=', normalizedUserId)
      .where('session.server_profile_id', '=', base.serverProfileId)
      .where('session.expires_at', '>', new Date())
      // lock the session row so one session can only be finalized once.
      // This is the session half of the canonical session -> record lock order;
      // `applyRejectedAttemptPolicy` below takes the record half. The lock names
      // `session` explicitly because `record` is the nullable side of a left join.
      .$call((query) => lockForUpdate(query, 'session'))
      .executeTakeFirst();
    if (!session) {
      throw new Error('recovery login session was not found');
    }
    const isDummyMissingRecord = readDatabaseBoolean(session.is_dummy_missing_record);
    if (!isDummyMissingRecord && session.state !== 'active') {
      throw new Error('recovery login session was not found');
    }
    const sessionRecordId = session.record_id === null ? null : String(session.record_id);
    const requestedRecordId = String(session.requested_record_id);
    const attemptId = session.attempt_id === null ? null : String(session.attempt_id);
    try {
      callRecoveryWasm('recoveryOpaqueServerFinishLogin', {
        serverLoginState: encodeBase64Url(session.server_login_state),
        credentialFinalization
      });
      if (isDummyMissingRecord) {
        throw new Error('OPAQUE recovery protocol operation failed');
      }
    } catch (error) {
      const policyResult = sessionRecordId === null
        ? {
            result: 'rejected',
            failureCount: 1,
            lockedUntil: null
          }
        : await applyRejectedAttemptPolicy(trx, {
            recordId: sessionRecordId,
            userId: normalizedUserId,
            serverProfileId: base.serverProfileId,
            failurePolicy: session.failure_policy,
            currentAttemptId: attemptId
          });
      await trx
        .deleteFrom('e2ee_recovery_opaque_login_sessions')
        .where('login_session_id', '=', loginSessionId)
        .execute();
      if (attemptId !== null) {
        await trx
          .updateTable('e2ee_recovery_attempts')
          .set({
            result: policyResult.result,
            failure_count: policyResult.failureCount,
            locked_until: policyResult.lockedUntil
          })
          .where('attempt_id', '=', attemptId)
          .execute();
      }
      return {
        serverProfileId: base.serverProfileId,
        recordId: requestedRecordId,
        loginSessionId,
        accepted: false,
        rejectionResult: policyResult.result,
        errorMessage: error instanceof Error ? error.message : 'OPAQUE recovery protocol operation failed'
      };
    }
    await trx
      .deleteFrom('e2ee_recovery_opaque_login_sessions')
      .where('login_session_id', '=', loginSessionId)
      .execute();
    if (attemptId !== null) {
      await trx
        .updateTable('e2ee_recovery_attempts')
        .set({
          result: 'success',
          failure_count: 0,
          locked_until: null
        })
        .where('attempt_id', '=', attemptId)
        .execute();
    }
    if (sessionRecordId === null) {
      throw new Error('recovery login session was not found');
    }
    // an accepted login mints ONE single-use token bound to this record.
    // Only its sha256 is persisted; the secret is returned to the caller once and
    // every recovery-gated operation consumes it exactly once.
    const recoveryLoginToken = crypto.randomBytes(32).toString('base64url');
    await trx
      .insertInto('e2ee_recovery_login_tokens')
      .values({
        token_id: crypto.randomUUID(),
        token_hash: hashRecoveryLoginToken(recoveryLoginToken),
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        record_id: sessionRecordId,
        purpose: RECOVERY_LOGIN_TOKEN_PURPOSE,
        expires_at: new Date(Date.now() + RECOVERY_SECRET_LOGIN_WINDOW_MS),
        consumed_at: null
      })
      .execute();
    return {
      serverProfileId: base.serverProfileId,
      recordId: sessionRecordId,
      loginSessionId,
      accepted: true,
      recoveryLoginToken
    };
  });
  if (result.accepted !== true) {
    throw new Error(result.errorMessage);
  }
  return result;
}

import { lockRecoveryOpaqueAdmission } from './opaqueOperations.js';
import crypto from 'crypto';
import { db } from '../kyselyDb.js';
import {
  assertRecoveryPersistenceReady,
  normalizeBaseContract,
  requireString,
  requireUuid,
  requireSafeInteger,
  requireEnum,
  lockForUpdate,
  decodeBase64Url,
  encodeBase64Url,
  decodeSha256,
  RECOVERY_BACKUP_NONCE_BYTES,
  RECOVERY_ED25519_SIGNATURE_BYTES,
  RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
  ACTIVE_RECOVERY_MODES,
  E2EE_RECOVERY_PROTOCOL,
  RECOVERY_BACKUP_AAD_FIELDS,
  RECOVERY_BACKUP_UPLOAD_SIGNATURE_FIELDS,
  UPLOAD_RECOVERY_BACKUP_FIELDS,
  FETCH_RECOVERY_BACKUP_FIELDS
} from './contracts.js';
import {
  canonicalJsonBytes,
  lockE2eeRootAuthorityInTransaction,
  requireEligibleE2eeDevice,
  verifyEd25519Signature
} from '../e2eeDeviceCredentialDb.js';
import { completeRecoveryKeyReplacement } from './keyReplacement.js';
import { mapBackupMetadata } from './mappers.js';
import { getEffectivePolicy } from './policyReferenceData.js';
import {
  requireNoBlockingRecoveryConsent,
  requireRecoveryRetrievalGateSatisfied,
  incrementAuditCounter
} from './authGates.js';

export async function uploadRecoveryBackup({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, UPLOAD_RECOVERY_BACKUP_FIELDS, 'e2eeUploadRecoveryBackup data');
  const normalizedUserId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const recoveryGeneration = requireSafeInteger(data.recoveryGeneration, 'recoveryGeneration', { min: 1 });
  const recoveryMode = requireEnum(data.recoveryMode, ACTIVE_RECOVERY_MODES, 'recoveryMode');
  const backupCiphertext = decodeBase64Url('backupCiphertext', data.backupCiphertext, {
    minBytes: 1,
    maxBytes: RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES
  });
  const ciphertextSha256 = decodeSha256('ciphertextSha256', data.ciphertextSha256);
  const backupNonce = decodeBase64Url('backupNonce', data.backupNonce, {
    minBytes: RECOVERY_BACKUP_NONCE_BYTES,
    maxBytes: RECOVERY_BACKUP_NONCE_BYTES
  });
  const aadSha256 = decodeSha256('aadSha256', data.aadSha256);
  const signedByDeviceId = requireUuid(data.signedByDeviceId, 'signedByDeviceId');
  const backupSignature = decodeBase64Url('backupSignature', data.backupSignature, {
    minBytes: RECOVERY_ED25519_SIGNATURE_BYTES,
    maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES
  });

  const backup = await db().transaction().execute(async (trx) => {
    await lockRecoveryOpaqueAdmission(trx, { userId: normalizedUserId, serverProfileId: base.serverProfileId });
    const activeRoot = await lockE2eeRootAuthorityInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      allowMissing: true
    });
    const signingDevice = await requireEligibleE2eeDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId: normalizedUserId,
      deviceId: signedByDeviceId,
      purpose: 'recovery backup upload'
    });
    const policy = await getEffectivePolicy(trx, normalizedUserId);
    if (backupCiphertext.length > policy.maxBackupBytes) {
      throw new Error('backupCiphertext exceeds the recovery quota');
    }
    const record = await trx
      .selectFrom('e2ee_recovery_opaque_records')
      .selectAll()
      .where('record_id', '=', recordId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', base.serverProfileId)
      .where('state', '=', 'active')
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!record) {
      const error = new Error('active recovery record was not found');
      error.code = 'E2EE_RECOVERY_RECORD_UNAVAILABLE';
      throw error;
    }
    if (String(record.recovery_mode) !== recoveryMode) {
      throw new Error('recoveryMode does not match the active recovery record');
    }
    const selectedBackupQuotaBytes = Number(record.backup_quota_bytes);
    if (!Number.isSafeInteger(selectedBackupQuotaBytes) || selectedBackupQuotaBytes < 1) {
      throw new Error('recovery record backup quota is invalid');
    }
    if (backupCiphertext.length > selectedBackupQuotaBytes) {
      throw new Error('backupCiphertext exceeds the user-selected recovery quota');
    }
    // the ciphertext digest, the AEAD associated-data digest and the
    // device signature are all recomputed server-side, so a forged upload can
    // neither displace the recoverable generation nor claim another device.
    const normalizedBackupNonce = encodeBase64Url(backupNonce);
    const computedCiphertextSha256 = crypto.createHash('sha256').update(backupCiphertext).digest();
    if (!computedCiphertextSha256.equals(ciphertextSha256)) {
      throw new Error('ciphertextSha256 does not match backupCiphertext');
    }
    const canonicalAadBytes = canonicalJsonBytes({
      recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
      serverProfileId: base.serverProfileId,
      recordId,
      recoveryGeneration,
      recoveryMode,
      backupNonce: normalizedBackupNonce
    }, RECOVERY_BACKUP_AAD_FIELDS, 'recovery backup associated data');
    const computedAadSha256 = crypto.createHash('sha256').update(canonicalAadBytes).digest();
    if (!computedAadSha256.equals(aadSha256)) {
      throw new Error('aadSha256 does not match the canonical recovery backup metadata');
    }
    verifyEd25519Signature({
      publicKeyBytes: Buffer.from(signingDevice.identity_public_key),
      payloadBytes: canonicalJsonBytes({
        recoveryProtocol: E2EE_RECOVERY_PROTOCOL,
        serverProfileId: base.serverProfileId,
        userId: normalizedUserId,
        recordId,
        recoveryGeneration,
        recoveryMode,
        backupNonce: normalizedBackupNonce,
        ciphertextSha256: encodeBase64Url(ciphertextSha256),
        aadSha256: encodeBase64Url(aadSha256)
      }, RECOVERY_BACKUP_UPLOAD_SIGNATURE_FIELDS, 'recovery backup upload'),
      signatureBytes: backupSignature,
      label: 'recovery backup upload'
    });
    await requireNoBlockingRecoveryConsent(trx, {
      recordId,
      userId: normalizedUserId
    });
    const replay = await trx.selectFrom('e2ee_recovery_backups').selectAll()
      .where('record_id', '=', recordId).where('recovery_generation', '=', recoveryGeneration).executeTakeFirst();
    if (replay) {
      const matches = replay.retention_state !== 'purged' && Buffer.from(replay.backup_ciphertext).equals(backupCiphertext)
        && Buffer.from(replay.ciphertext_sha256).equals(ciphertextSha256) && Buffer.from(replay.backup_nonce).equals(backupNonce)
        && Buffer.from(replay.aad_sha256).equals(aadSha256) && Buffer.from(replay.backup_signature).equals(backupSignature)
        && String(replay.signed_by_device_id) === signedByDeviceId && replay.recovery_mode === recoveryMode;
      if (!matches) {
        const error = new Error('Recovery upload replay does not match the committed bytes');
        error.code = 'E2EE_RECOVERY_UPLOAD_CONFLICT';
        throw error;
      }
      return replay;
    }
    const latest = await trx
      .selectFrom('e2ee_recovery_backups')
      .select(['recovery_generation'])
      .where('record_id', '=', recordId)
      .where('retention_state', '=', 'latest')
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (latest && recoveryGeneration <= Number(latest.recovery_generation)) {
      throw new Error('recoveryGeneration must be greater than the latest backup generation');
    }
    await trx
      .updateTable('e2ee_recovery_threshold_requests')
      .set({ request_state: 'expired' })
      .where('record_id', '=', recordId)
      .where('recovery_generation', '<', recoveryGeneration)
      .where('request_state', 'in', ['pending', 'approved'])
      .execute();
    await trx
      .updateTable('e2ee_recovery_backups')
      .set({
        retention_state: 'retained',
        compacted_at: new Date()
      })
      .where('record_id', '=', recordId)
      .where('retention_state', '=', 'latest')
      .execute();
    if (!latest) {
      await completeRecoveryKeyReplacement(trx, {
        userId: normalizedUserId,
        serverProfileId: base.serverProfileId,
        recordId,
        activeRoot
      });
    }
    const inserted = await trx
      .insertInto('e2ee_recovery_backups')
      .values({
        record_id: recordId,
        user_id: normalizedUserId,
        server_profile_id: base.serverProfileId,
        recovery_generation: recoveryGeneration,
        recovery_mode: recoveryMode,
        backup_ciphertext: backupCiphertext,
        ciphertext_size_bytes: backupCiphertext.length,
        ciphertext_sha256: ciphertextSha256,
        backup_nonce: backupNonce,
        aad_sha256: aadSha256,
        signed_by_device_id: signedByDeviceId,
        backup_signature: backupSignature,
        retention_state: 'latest'
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    // Purging clears the payload columns and resets the ciphertext size.
    const retained = await trx
      .selectFrom('e2ee_recovery_backups')
      .select(['backup_id'])
      .where('record_id', '=', recordId)
      .where('retention_state', '=', 'retained')
      .orderBy('recovery_generation', 'desc')
      .execute();
    const surplus = retained.slice(Math.max(0, policy.maxRetainedGenerations - 1));
    if (surplus.length > 0) {
      await trx
        .updateTable('e2ee_recovery_backups')
        .set({
          retention_state: 'purged',
          purged_at: new Date(),
          backup_ciphertext: null,
          backup_nonce: null,
          backup_signature: null,
          ciphertext_sha256: null,
          aad_sha256: null,
          ciphertext_size_bytes: 0
        })
        .where('backup_id', 'in', surplus.map((row) => row.backup_id))
        .execute();
    }
    // Apply the quota across all retained generations.
    const retainedBytesRow = await trx
      .selectFrom('e2ee_recovery_backups')
      .select((eb) => eb.fn.sum('ciphertext_size_bytes').as('total'))
      .where('record_id', '=', recordId)
      .where('retention_state', 'in', ['latest', 'retained'])
      .executeTakeFirst();
    const retainedBytes = Number(retainedBytesRow?.total ?? 0);
    if (retainedBytes > policy.maxBackupBytes * policy.maxRetainedGenerations) {
      throw new Error('retained recovery backups exceed the aggregate recovery quota');
    }
    await incrementAuditCounter(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      columnName: 'backup_upload_count'
    });
    return inserted;
  });

  return {
    serverProfileId: base.serverProfileId,
    backup: mapBackupMetadata(backup)
  };
}

export async function fetchRecoveryBackup({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, FETCH_RECOVERY_BACKUP_FIELDS, 'e2eeFetchRecoveryBackup data');
  const normalizedUserId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const recoveryLoginToken = requireString(data.recoveryLoginToken, 'recoveryLoginToken');

  const backup = await db().transaction().execute(async (trx) => {
    await requireRecoveryRetrievalGateSatisfied(trx, {
      recordId,
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      recoveryLoginToken
    });
    const latest = await trx
      .selectFrom('e2ee_recovery_backups')
      .selectAll()
      .where('record_id', '=', recordId)
      .where('retention_state', '=', 'latest')
      .executeTakeFirst();
    if (!latest) {
      throw new Error('recovery backup was not found');
    }
    await incrementAuditCounter(trx, {
      userId: normalizedUserId,
      serverProfileId: base.serverProfileId,
      columnName: 'recovery_attempt_count'
    });
    return latest;
  });

  return {
    serverProfileId: base.serverProfileId,
    backup: mapBackupMetadata(backup),
    backupCiphertext: encodeBase64Url(backup.backup_ciphertext)
  };
}

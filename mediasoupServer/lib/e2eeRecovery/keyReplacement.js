import crypto from 'crypto';
import { createCodedError } from '../e2eeDeviceCredentialDb.js';
import { lockForUpdate } from './contracts.js';
import { insertRecoverySecurityNotice } from './authGates.js';
import { listRunningHistoryRestores } from './historyBackup.js';

const OPEN_REPLACEMENT_STATES = Object.freeze(['started', 'registered']);

function restoreRunningError(restores) {
  const labels = restores.map(restore => restore.deviceLabel).join(', ');
  return createCodedError('E2EE_RECOVERY_HISTORY_RESTORE_RUNNING',
    `Saved messages are still being restored on ${labels}. Replace your recovery key after that finishes.`);
}

async function stampEscrowBlob(trx, escrowBlobId) {
  if (escrowBlobId === null) return;
  await trx.updateTable('e2ee_root_escrow_blobs').set({ rotated_out_at: new Date() })
    .where('id', '=', String(escrowBlobId)).where('rotated_out_at', 'is', null).execute();
}

export async function beginRecoveryKeyReplacement(trx, { userId, serverProfileId, registrationSessionId, setupDeviceId }) {
  const restores = await listRunningHistoryRestores(trx, { userId, serverProfileId });
  if (restores.length > 0) throw restoreRunningError(restores);
  await abandonRecoveryKeyReplacements(trx, { userId, serverProfileId, reason: 'superseded' });
  const now = new Date();
  return await trx.insertInto('e2ee_recovery_key_replacements').values({
    replacement_id: crypto.randomUUID(),
    user_id: userId,
    server_profile_id: serverProfileId,
    registration_session_id: registrationSessionId,
    setup_device_id: setupDeviceId,
    record_id: null,
    staged_escrow_blob_id: null,
    state: 'started',
    abandon_reason: null,
    created_at: now,
    updated_at: now,
    settled_at: null
  }).returningAll().executeTakeFirstOrThrow();
}

export async function lockStartedRecoveryKeyReplacement(trx, { userId, serverProfileId, registrationSessionId }) {
  const replacement = await trx.selectFrom('e2ee_recovery_key_replacements').selectAll()
    .where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId)
    .where('registration_session_id', '=', registrationSessionId)
    .$call(lockForUpdate).executeTakeFirst();
  if (replacement?.state === 'abandoned' && replacement.abandon_reason === 'restored-from-current-key') {
    throw createCodedError('E2EE_RECOVERY_KEY_REPLACEMENT_ABANDONED',
      'Recovery key setup was cancelled because a device restored from your current key. Set up your recovery key again.');
  }
  if (replacement?.state !== 'started') {
    throw createCodedError('E2EE_RECOVERY_KEY_REPLACEMENT_UNAVAILABLE',
      'This recovery key setup is no longer open. Set up your recovery key again.');
  }
  return replacement;
}

export async function stageRecoveryKeyEscrow(trx, { replacement, escrowBlobId }) {
  await stampEscrowBlob(trx, replacement.staged_escrow_blob_id);
  await trx.updateTable('e2ee_recovery_key_replacements')
    .set({ staged_escrow_blob_id: escrowBlobId, updated_at: new Date() })
    .where('replacement_id', '=', String(replacement.replacement_id)).execute();
}

export async function markRecoveryKeyReplacementRegistered(trx, { replacementId, recordId }) {
  await trx.updateTable('e2ee_recovery_key_replacements')
    .set({ state: 'registered', record_id: recordId, updated_at: new Date() })
    .where('replacement_id', '=', String(replacementId)).where('state', '=', 'started').executeTakeFirstOrThrow();
}

export async function completeRecoveryKeyReplacement(trx, { userId, serverProfileId, recordId, activeRoot }) {
  const replacement = await trx.selectFrom('e2ee_recovery_key_replacements').selectAll()
    .where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId).where('record_id', '=', recordId)
    .$call(lockForUpdate).executeTakeFirst();
  if (replacement?.state !== 'registered') throw new Error('recovery key replacement is not registered for this record');
  const now = new Date();
  const staged = replacement.staged_escrow_blob_id === null ? null : await trx.selectFrom('e2ee_root_escrow_blobs')
    .select(['id', 'root_generation']).where('id', '=', String(replacement.staged_escrow_blob_id))
    .where('rotated_out_at', 'is', null).executeTakeFirst();
  if (staged) {
    if (activeRoot && Number(staged.root_generation) === Number(activeRoot.generation)) {
      if (activeRoot.escrow_blob_id !== null && String(activeRoot.escrow_blob_id) !== String(staged.id)) {
        await stampEscrowBlob(trx, activeRoot.escrow_blob_id);
      }
      await trx.updateTable('e2ee_user_identity_roots').set({ escrow_blob_id: String(staged.id) })
        .where('root_id', '=', activeRoot.root_id).execute();
    } else {
      await stampEscrowBlob(trx, staged.id);
    }
  }
  await trx.updateTable('e2ee_recovery_opaque_records').set({ state: 'rotated', updated_at: now })
    .where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId)
    .where('state', '=', 'active').where('record_id', '!=', recordId).execute();
  await trx.updateTable('e2ee_recovery_key_replacements').set({ state: 'completed', updated_at: now, settled_at: now })
    .where('replacement_id', '=', String(replacement.replacement_id)).execute();
  await insertRecoverySecurityNotice(trx, {
    userId,
    serverProfileId,
    recordId,
    noticeKind: 'recovery_setup',
    visibleNotice: 'Your recovery key was replaced. Only the new key restores your account.',
    encryptedNoticeRef: `recovery-key-replaced:${replacement.replacement_id}`
  });
}

export async function abandonRecoveryKeyReplacements(trx, { userId, serverProfileId, reason }) {
  const open = await trx.selectFrom('e2ee_recovery_key_replacements').selectAll()
    .where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId)
    .where('state', 'in', OPEN_REPLACEMENT_STATES).orderBy('created_at', 'asc')
    .$call(lockForUpdate).execute();
  const now = new Date();
  for (const replacement of open) {
    await trx.updateTable('e2ee_recovery_key_replacements')
      .set({ state: 'abandoned', abandon_reason: reason, updated_at: now, settled_at: now })
      .where('replacement_id', '=', String(replacement.replacement_id)).execute();
    await stampEscrowBlob(trx, replacement.staged_escrow_blob_id);
    if (replacement.state === 'registered') {
      await trx.updateTable('e2ee_recovery_opaque_records').set({ state: 'rotated', updated_at: now })
        .where('record_id', '=', String(replacement.record_id)).where('state', '=', 'active').execute();
    } else if (replacement.registration_session_id !== null) {
      await trx.deleteFrom('e2ee_recovery_opaque_registration_sessions')
        .where('registration_session_id', '=', String(replacement.registration_session_id)).execute();
    }
  }
  if (reason === 'restored-from-current-key' && open.length > 0) {
    await insertRecoverySecurityNotice(trx, {
      userId,
      serverProfileId,
      noticeKind: 'recovery_setup',
      visibleNotice: 'A recovery key replacement was cancelled because a device was restored with your current key. Set up a new recovery key after the restore finishes.',
      encryptedNoticeRef: `recovery-key-replacement-abandoned:${open[0].replacement_id}`
    });
  }
  return open;
}

import { getServerProfileIdInTransaction } from '../e2eeServerProfileDb.js';
import { isoTimestamp } from '../serverDateTime.js';
import {
  assertRecoveryPersistenceReady,
  requireString,
  requireEnum,
  ACCOUNT_LIFECYCLE_EVENTS,
  ACCOUNT_CLEANUP_POLICIES
} from './contracts.js';
import { incrementAuditCounter } from './authGates.js';

async function getAccountCleanupPolicy(trx) {
  const row = await trx
    .selectFrom('e2ee_recovery_policy_defaults')
    .select('default_account_cleanup_policy')
    .where('singleton_id', '=', true)
    .executeTakeFirstOrThrow();
  const cleanupPolicy = requireEnum(
    row.default_account_cleanup_policy,
    ACCOUNT_CLEANUP_POLICIES,
    'defaultAccountCleanupPolicy'
  );
  return cleanupPolicy;
}

async function purgeRecoveryRowsForAccountLifecycle(trx, { userId, serverProfileId }) {
  await trx
    .deleteFrom('e2ee_recovery_opaque_registration_sessions')
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .execute();
  await trx
    .deleteFrom('e2ee_recovery_opaque_login_sessions')
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .execute();
  await trx
    .deleteFrom('e2ee_recovery_backups')
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .execute();
  await trx
    .deleteFrom('e2ee_recovery_opaque_records')
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .execute();
  await trx
    .updateTable('e2ee_recovery_consents')
    .set({
      consent_state: 'rejected',
      decided_at: new Date()
    })
    .where('user_id', '=', userId)
    .where('consent_state', '=', 'pending')
    .execute();

  await incrementAuditCounter(trx, {
    userId,
    serverProfileId,
    columnName: 'destroyed_backup_count'
  });
}

export async function applyRecoveryAccountLifecycleCleanupInTransaction(trx, { userId, lifecycleEvent }) {
  assertRecoveryPersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedLifecycleEvent = requireEnum(lifecycleEvent, ACCOUNT_LIFECYCLE_EVENTS, 'lifecycleEvent');
  const serverProfileId = await getServerProfileIdInTransaction(trx);
  const cleanupPolicy = await getAccountCleanupPolicy(trx);
  await purgeRecoveryRowsForAccountLifecycle(trx, { userId: normalizedUserId, serverProfileId });
  const purgedAt = new Date();
  const job = await trx
    .insertInto('e2ee_recovery_account_cleanup_jobs')
    .values({
      user_id: normalizedUserId,
      server_profile_id: serverProfileId,
      lifecycle_event: normalizedLifecycleEvent,
      cleanup_policy: cleanupPolicy,
      purge_after: purgedAt,
      job_state: 'completed',
      completed_at: purgedAt
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return {
    serverProfileId,
    cleanupJobId: String(job.cleanup_job_id),
    lifecycleEvent: normalizedLifecycleEvent,
    cleanupPolicy,
    jobState: 'completed',
    purgeAfter: isoTimestamp(job.purge_after, 'accountCleanupJob.purgeAfter')
  };
}

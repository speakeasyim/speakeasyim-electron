import { failRetainedHistoryTransfers } from './historyTransfer.js';
import { USER_VISIBLE_APPLICATION_EVENT_KINDS } from './contracts.js';
import { assertDeliveryPersistenceReady } from './transactionInfra.js';
import { db, normalizeSqliteWriteValue } from '../kyselyDb.js';
import {
  DEFAULT_E2EE_ENCRYPTED_HISTORY_RETENTION_DAYS,
  getRuntimeConfigValue
} from '../runtimeConfig.js';

export async function purgeExpiredEncryptedHistory() {
  assertDeliveryPersistenceReady();
  const retentionDays = await getRuntimeConfigValue(
    'e2ee.encryptedHistoryRetentionDays',
    DEFAULT_E2EE_ENCRYPTED_HISTORY_RETENTION_DAYS
  );
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const result = await db()
    .deleteFrom('e2ee_group_events')
    .where('created_at', '<', cutoff)
    .where('event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
    .executeTakeFirst();
  const values = await db().selectFrom('rooms').select('message_retention_days').distinct()
    .where('message_retention_days', '>', 0).where('message_retention_days', '<', retentionDays).execute();
  const roomScoped = [];
  for (const { message_retention_days: days } of values) {
    const roomCutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const deleted = await db().deleteFrom('e2ee_group_events')
      .where('created_at', '<', roomCutoff)
      .where('event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
      .where('room_id', 'in', db().selectFrom('rooms').select('id').where('message_retention_days', '=', days))
      .executeTakeFirst();
    roomScoped.push({ days, deletedRows: Number(deleted.numDeletedRows) });
  }
  return {
    cutoff: cutoff.toISOString(),
    deletedRows: Number(result?.numDeletedRows || 0),
    roomScoped
  };
}

export const ATTACHMENT_DOWNLOAD_TICKET_RETENTION_BATCH_SIZE = 500;

export async function purgeExpiredAttachmentDownloadTickets({
  now = new Date(),
  batchSize = ATTACHMENT_DOWNLOAD_TICKET_RETENTION_BATCH_SIZE,
  queryDb = db()
} = {}) {
  assertDeliveryPersistenceReady();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('now must be a valid Date');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error('batchSize must be a positive integer');
  }
  const cutoff = normalizeSqliteWriteValue(now);
  const expired = await queryDb
    .selectFrom('e2ee_attachment_download_tickets')
    .select('ticket_id')
    .where('expires_at', '<=', cutoff)
    .orderBy('expires_at', 'asc')
    .orderBy('ticket_id', 'asc')
    .limit(batchSize)
    .execute();
  const ticketIds = expired.map((row) => String(row.ticket_id));
  if (ticketIds.length === 0) {
    return { deletedRows: 0, hasMore: false };
  }
  const result = await queryDb
    .deleteFrom('e2ee_attachment_download_tickets')
    .where('ticket_id', 'in', ticketIds)
    .where('expires_at', '<=', cutoff)
    .executeTakeFirst();
  return {
    deletedRows: Number(result?.numDeletedRows || 0),
    hasMore: ticketIds.length === batchSize
  };
}

export async function purgeSettledHistoryTransferRequests() {
  assertDeliveryPersistenceReady();
  const retentionDays = await getRuntimeConfigValue(
    'e2ee.encryptedHistoryRetentionDays',
    DEFAULT_E2EE_ENCRYPTED_HISTORY_RETENTION_DAYS
  );
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const settled = await db()
    .updateTable('e2ee_history_transfer_requests')
    .set({ status: 'expired', decided_at: new Date() })
    .where('status', '=', 'pending')
    .where('expires_at', '<=', new Date())
    .executeTakeFirst();
  const retained = await failRetainedHistoryTransfers({ cutoff });
  const deleted = await db()
    .deleteFrom('e2ee_history_transfer_requests')
    .where('status', 'in', ['approved', 'rejected', 'expired'])
    .where('expires_at', '<', cutoff)
    .executeTakeFirst();
  const failed = await db().deleteFrom('e2ee_history_transfer_requests').where('status', '=', 'failed').where('decided_at', '<', cutoff).executeTakeFirst();
  return {
    cutoff: cutoff.toISOString(),
    settledRows: Number(settled?.numUpdatedRows ?? 0),
    failedRows: retained.failedRows,
    deletedRows: Number(deleted?.numDeletedRows ?? 0) + Number(failed.numDeletedRows)
  };
}

export const RETENTION_PURGEABLE_PROTOCOL_CONTROL_EVENT_KINDS = Object.freeze(['history_request', 'history_grant']);

export async function purgeExpiredEncryptedRoomProtocolControlEvents() {
  assertDeliveryPersistenceReady();
  const retentionDays = await getRuntimeConfigValue(
    'e2ee.encryptedHistoryRetentionDays',
    DEFAULT_E2EE_ENCRYPTED_HISTORY_RETENTION_DAYS
  );
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const result = await db()
    .deleteFrom('e2ee_group_events')
    .where('created_at', '<', cutoff)
    .where('event_kind', 'in', RETENTION_PURGEABLE_PROTOCOL_CONTROL_EVENT_KINDS)
    .executeTakeFirst();
  return {
    cutoff: cutoff.toISOString(),
    deletedRows: Number(result?.numDeletedRows || 0)
  };
}

import { runAuthorityWriteTransaction } from '../e2eeDelivery/transactionInfra.js';
import { finalizeRetiredRoomAuthorityScopeInTransaction, inspectRoomAuthorityRetirementInTransaction } from '../e2eeRoomAuthorityTransitions.js';
import { db, isPostgres, withOperationProtectedTableScope } from '../kyselyDb.js';
import { normalizeDate, toDbTimestamp } from '../serverDateTime.js';
import {
  addDays,
  rethrowMembershipTransactionError
} from './mutationKernel.js';
import { abandonExpiredPrivateRoomReservation } from './roomReservation.js';

export const PRIVATE_ROOM_RESERVATION_RETENTION_GRACE_DAYS = 7;
export const PRIVATE_ROOM_RESERVATION_RETENTION_BATCH_SIZE = 100;

export async function purgeExpiredPrivateRoomReservations({ now = new Date() } = {}) {
  return withOperationProtectedTableScope({
    reason: 'reservationRetention.purgeExpiredPrivateRoomReservations',
    tables: ['private_room_membership_operations'],
    actions: ['select', 'update', 'delete']
  }, async () => {
    const nowForDb = toDbTimestamp(now, 'now');
    const expired = await db()
      .selectFrom('private_room_membership_operations')
      .select(['operation_id', 'room_id'])
      .where('operation_kind', '=', 'create_reserve')
      .where('status', '=', 'pending')
      .where('expires_at', '<=', nowForDb)
      .orderBy('expires_at', 'asc')
      .orderBy('operation_id', 'asc')
      .limit(PRIVATE_ROOM_RESERVATION_RETENTION_BATCH_SIZE)
      .execute();
    const abandonedOperationIds = [];
    for (const row of expired) {
      const reserveOperationId = String(row.operation_id);
      const roomId = String(row.room_id);
      const abandonedNow = await runAuthorityWriteTransaction((trx) => (
        abandonExpiredPrivateRoomReservation(trx, { roomId, reserveOperationId })
      )).catch(rethrowMembershipTransactionError);
      if (abandonedNow) abandonedOperationIds.push(reserveOperationId);
    }

    const purgeCutoff = toDbTimestamp(
      addDays(now, -PRIVATE_ROOM_RESERVATION_RETENTION_GRACE_DAYS),
      'purgeCutoff'
    );
    const abandoned = await db()
      .selectFrom('private_room_membership_operations')
      .select(['operation_id', 'room_id'])
      .where('operation_kind', '=', 'create_reserve')
      .where('status', '=', 'abandoned')
      .where('completed_at', '<=', purgeCutoff)
      .where('room_id', 'is not', null)
      .orderBy('completed_at', 'asc')
      .orderBy('operation_id', 'asc')
      .limit(PRIVATE_ROOM_RESERVATION_RETENTION_BATCH_SIZE)
      .execute();
    const purgedOperationIds = [];
    let deletedAuditRowCount = 0;
    for (const row of abandoned) {
      const reserveOperationId = String(row.operation_id);
      const roomId = String(row.room_id);
      const inspection = await runAuthorityWriteTransaction(trx => inspectRoomAuthorityRetirementInTransaction(trx, { roomId }));
      if (!inspection.ready) continue;
      const purged = await runAuthorityWriteTransaction(async (trx) => {
        const operation = await trx
          .selectFrom('private_room_membership_operations')
          .select(['operation_id', 'room_id', 'operation_kind', 'status', 'completed_at'])
          .where('operation_id', '=', reserveOperationId)
          .executeTakeFirst();
        if (
          !operation
          || String(operation.room_id || '') !== roomId
          || String(operation.operation_kind) !== 'create_reserve'
          || String(operation.status) !== 'abandoned'
          || normalizeDate(operation.completed_at, 'completed_at').getTime() > normalizeDate(purgeCutoff, 'purgeCutoff').getTime()
        ) {
          return null;
        }
        let roomQuery = trx
          .selectFrom('rooms')
          .select(['id', 'private_room_bootstrap_state'])
          .where('id', '=', roomId);
        if (isPostgres()) {
          roomQuery = roomQuery.forUpdate();
        }
        const room = await roomQuery.executeTakeFirst();
        if (!room || String(room.private_room_bootstrap_state) !== 'abandoned') {
          throw new Error(`Cannot purge reservation ${reserveOperationId} without its abandoned room`);
        }
        if (!(await inspectRoomAuthorityRetirementInTransaction(trx, { roomId })).ready) return null;
        await finalizeRetiredRoomAuthorityScopeInTransaction(trx, { roomId });
        await trx
          .deleteFrom('rooms')
          .where('id', '=', roomId)
          .where('private_room_bootstrap_state', '=', 'abandoned')
          .executeTakeFirstOrThrow();
        const auditDelete = await trx
          .deleteFrom('audit_logs')
          .where('action', '=', 'PRIVATE_ROOM_MEMBERSHIP_CREATE_RESERVE')
          .where('target_type', '=', 'private_room')
          .where('target_id', '=', roomId)
          .executeTakeFirst();
        await trx
          .deleteFrom('private_room_membership_operations')
          .where('operation_id', '=', reserveOperationId)
          .where('status', '=', 'abandoned')
          .executeTakeFirstOrThrow();
        return Number(auditDelete.numDeletedRows || 0);
      }).catch(rethrowMembershipTransactionError);
      if (purged !== null) {
        purgedOperationIds.push(reserveOperationId);
        deletedAuditRowCount += purged;
      }
    }

    return {
      abandonedOperationIds,
      purgedOperationIds,
      deletedAuditRowCount,
      hasMore: expired.length === PRIVATE_ROOM_RESERVATION_RETENTION_BATCH_SIZE
        || abandoned.length === PRIVATE_ROOM_RESERVATION_RETENTION_BATCH_SIZE
    };
  });
}

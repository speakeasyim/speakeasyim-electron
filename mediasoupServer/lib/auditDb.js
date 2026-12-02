import { filterRoomTelemetryRows } from './conversationAccessService.js';
import { db } from './kyselyDb.js';
import { v4 as uuidv4 } from 'uuid';
import { sql } from 'kysely';
import Logger from './Logger.js';
import { sanitizeData, isDataSanitized } from './dataSanitizer.js';
import { isoTimestamp } from './serverDateTime.js';

const logger = new Logger('auditDb');

function buildAuditDetails(data) {
  const sanitizedDetails = sanitizeData(data, {
    redactWith: '[REDACTED]',
    maxDepth: 5
  });

  if (!isDataSanitized(sanitizedDetails)) {
    if (logger.warn.enabled) {
      logger.warn('Audit log data may contain sensitive information, extra sanitization applied');
    }

    if (sanitizedDetails && typeof sanitizedDetails === 'object') {
      sanitizedDetails.password = '[REDACTED]';
      sanitizedDetails.token = '[REDACTED]';
      sanitizedDetails.secret = '[REDACTED]';
    }
  }

  return sanitizedDetails;
}

export async function getAuditLogsWithUsers(viewerId, limit = 50, offset = 0) {
  const page = [];
  const roomAccess = new Map();
  let total = 0;
  let excludedInvalidDataCount = 0;
  let cursor = null;
  while (true) {
    let query = db()
      .selectFrom('audit_logs as al')
      .leftJoin('user as u', 'u.id', 'al.actor_id')
      .select([
        'al.id', 'al.actor_id', 'al.actor_kind', 'al.action',
        'al.target_type', 'al.target_id', 'al.data', 'al.created_at',
        'u.name as actor_name', 'u.email as actor_email',
        sql`CAST(al.created_at AS TEXT)`.as('cursor_created_at')
      ])
      .orderBy('al.created_at', 'desc')
      .orderBy('al.id', 'desc')
      .limit(500);
    if (cursor !== null) {
      query = query.where((eb) => eb.or([
        eb('al.created_at', '<', cursor.cursor_created_at),
        eb.and([eb('al.created_at', '=', cursor.cursor_created_at), eb('al.id', '<', cursor.id)])
      ]));
    }
    const rows = await query.execute();
    for (const row of rows) {
      let data;
      try {
        data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        excludedInvalidDataCount += 1;
        logger.error('Audit row has invalid JSON; excluded from room-scoped read', { auditId: row.id });
        continue;
      }
      const roomId = data?.roomId;
      if (row.action === 'TELEMETRY_CLEANUP' && typeof roomId !== 'string') continue;
      if (roomId !== undefined) {
        if (!roomAccess.has(roomId)) {
          roomAccess.set(roomId, (await filterRoomTelemetryRows(viewerId, [{ roomId }], 'roomId')).length === 1);
        }
        if (!roomAccess.get(roomId)) continue;
      }
      if (total >= offset && page.length < limit) {
        const publicRow = { ...row, created_at: isoTimestamp(row.created_at, 'auditLog.created_at') };
        delete publicRow.cursor_created_at;
        page.push(publicRow);
      }
      total += 1;
    }
    if (rows.length < 500) break;
    cursor = rows[rows.length - 1];
  }
  return { logs: page, total, excludedInvalidDataCount };
}

/**
 * Writes an audit log entry.
 *
 * Fail-closed: a rejected validation or a failed insert throws, so the enclosing
 * request fails rather than reporting an audit write that never happened.
 * Callers must not swallow the rejection.
 *
 * @param {Object} params
 * @param {string|null} params.actorId - User ID performing the action (null for system)
 * @param {string} params.action - Action identifier (e.g., 'USER_LOGIN', 'ROOM_CREATE')
 * @param {string} params.targetType - Resource type (e.g., 'user', 'room', 'system')
 * @param {string|null} params.targetId - Resource ID being acted upon
 * @param {Object} params.data - Additional details/metadata
 */
export async function logEvent({
  actorId = null,
  action,
  targetType,
  targetId = null,
  data = {},
  queryDb = db()
}) {
  if (typeof action !== 'string' || action.trim().length === 0) {
    throw new Error('audit logEvent requires a non-empty action string');
  }

  if (typeof targetType !== 'string' || targetType.trim().length === 0) {
    throw new Error('audit logEvent requires a non-empty targetType string');
  }

  const sanitizedDetails = buildAuditDetails(data);

  if (logger.debug.enabled) {
    logger.debug('Writing sanitized audit log', {
      actorId,
      action,
      targetType,
      targetId,
      detailsKeys: Object.keys(sanitizedDetails)
    });
  }

  const auditId = uuidv4();
  const serializedData = JSON.stringify(sanitizedDetails);

  const insertData = {
    id: auditId,
    actor_kind: actorId === null ? 'none' : 'account',
    actor_id: actorId === null
      ? null
      : queryDb.selectFrom('user').select('id').where('id', '=', String(actorId)).limit(1),
    action,
    target_type: targetType,
    target_id: targetId,
    data: serializedData
  };

  const insertAuditRow = () => queryDb
    .insertInto('audit_logs')
    .values(insertData)
    .execute();
  try {
    await insertAuditRow();
  } catch (error) {
    // Postgres RI checks read latest-committed state, so an actor purged
    // mid-statement beats the NULL-degrade subquery; one re-run restores it.
    if (!/audit_logs_actor_id_fkey|FOREIGN KEY constraint failed/u.test(String(error?.message || ''))) {
      throw error;
    }
    await insertAuditRow();
  }

  if (logger.debug.enabled) {
    logger.debug('Sanitized audit log written successfully', { action, targetType, targetId });
  }
}

export async function cleanOldLogs(daysToKeep, { batchSize = 5000 } = {}) {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

  const batch = await db()
    .selectFrom('audit_logs')
    .select('id')
    .where('created_at', '<', cutoffDate)
    .orderBy('created_at', 'asc')
    .limit(batchSize)
    .execute();
  if (batch.length === 0) {
    return { deletedRows: 0, hasMore: false };
  }
  const result = await db()
    .deleteFrom('audit_logs')
    .where('id', 'in', batch.map((row) => row.id))
    .executeTakeFirst();

  return {
    deletedRows: Number(result.numDeletedRows || 0),
    hasMore: batch.length === batchSize
  };
}

/**
 * Get audit logs for a specific user
 * @param {string} actorId - User ID to filter by
 * @param {number} limit - Number of records to return
 * @param {number} offset - Offset for pagination
 * @returns {Promise<Array>} Array of audit logs
 */
export async function getUserAuditLogs(actorId, limit = 50, offset = 0) {
  const logs = await db()
    .selectFrom('audit_logs')
    .select([
      'id',
      'actor_id',
      'action',
      'target_type',
      'target_id',
      'data',
      'created_at'
    ])
    .where('actor_id', '=', actorId)
    .orderBy('created_at', 'desc').orderBy('id', 'desc')
    .limit(limit)
    .offset(offset)
    .execute();
  
  return logs;
}

export default { 
  logEvent, 
  getAuditLogsWithUsers,
  cleanOldLogs,
  getUserAuditLogs
};

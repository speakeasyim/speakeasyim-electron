import { logEvent } from './auditDb.js';

/**
 * Writes an audit log row.
 *
 * Fail-closed pass-through: `action` and `targetType` are required non-empty
 * strings and a failed audit insert rejects. Callers must await and must not
 * swallow the rejection — a swallowed rejection reports a write that never
 * happened. Any per-request context that is not a column (client IP, user
 * agent, handler name) belongs inside `data`.
 *
 * @param {Object} opts
 * @param {string|null} opts.actorId - UUID of the user, or null for system.
 * @param {string} opts.action - action identifier, e.g., 'ws.producer_closed'
 * @param {string} opts.targetType - e.g., 'producer', 'peer', 'room'
 * @param {string|null} opts.targetId - UUID of the target entity.
 * @param {Object} [opts.data] - Additional JSON payload.
 * @throws {Error} when `action` or `targetType` is missing/blank, or the insert fails.
 */
export async function logAudit({ actorId = null, action, targetType, targetId = null, data = {} }) {
  return logEvent({
    actorId,
    action,
    targetType,
    targetId,
    data
  });
}

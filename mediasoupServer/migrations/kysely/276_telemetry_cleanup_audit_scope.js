import { isPostgres, sql } from '../../lib/kyselyDb.js';

export async function up(db) {
  const cleanup = db.updateTable('audit_logs').where('action', '=', 'TELEMETRY_CLEANUP');
  if (isPostgres()) {
    await cleanup.set({ data: sql`jsonb_set(data, '{roomId}', 'null'::jsonb)` })
      .where(sql`jsonb_typeof(data) = 'object' AND data -> 'roomId' IS NULL`).execute();
  } else {
    await cleanup.set({ data: sql`json_insert(data, '$.roomId', NULL)` })
      .where(sql`CASE WHEN json_valid(data) THEN json_type(data) = 'object' AND json_type(data, '$.roomId') IS NULL ELSE false END`).execute();
  }
}

export async function down() {
  throw new Error('276_telemetry_cleanup_audit_scope is forward-only');
}

import { sql } from 'kysely';
import { isPostgres, isSqlite } from '../../lib/kyselyDb.js';

const MIGRATION = '004_room_removal_history_boundary';

async function apply(db) {
  await db.schema.alterTable('room_member_removals').addColumn('history_boundary_state', 'text',
    column => column.notNull().defaultTo('unknown').check(sql`history_boundary_state IN ('recorded', 'unknown')`)).execute();
  await db.schema.alterTable('room_member_removals').addColumn('history_end_event_id', 'bigint',
    column => column.check(sql`history_end_event_id >= 1`)).execute();
  if (isPostgres()) {
    await sql`UPDATE room_member_removals AS removal SET history_boundary_state = 'recorded', history_end_event_id = (SELECT max(event.event_id) FROM e2ee_group_events AS event WHERE event.room_id = removal.room_id AND event.event_kind = 'application' AND event.created_at <= removal.removed_at) WHERE EXISTS (SELECT 1 FROM e2ee_group_events AS event WHERE event.room_id = removal.room_id AND event.event_kind = 'application' AND event.created_at <= removal.removed_at)`.execute(db);
    return;
  }
  await sql`UPDATE room_member_removals AS removal SET history_boundary_state = 'recorded', history_end_event_id = (SELECT max(event.event_id) FROM e2ee_group_events AS event WHERE event.room_id = removal.room_id AND event.event_kind = 'application' AND julianday(event.created_at) <= julianday(removal.removed_at)) WHERE EXISTS (SELECT 1 FROM e2ee_group_events AS event WHERE event.room_id = removal.room_id AND event.event_kind = 'application' AND julianday(event.created_at) <= julianday(removal.removed_at))`.execute(db);
}

export async function up(db) {
  if (!isPostgres() && !isSqlite()) throw new Error(`${MIGRATION}: unsupported dialect`);
  if (db.isTransaction) await apply(db);
  else await db.transaction().execute(apply);
}

export async function down() {
  throw new Error(`${MIGRATION} is forward-only`);
}

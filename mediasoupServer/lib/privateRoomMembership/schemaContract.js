import { sql } from 'kysely';
import { isPostgres, isSqlite } from '../kyselyDb.js';

const REQUIRED_TABLES = Object.freeze([
  'private_room_membership_generation_counters',
  'private_room_membership_mutation_locks',
  'private_room_membership_event_effects',
  'private_room_admission_authorizations',
  'private_room_owner_role_transitions',
  'private_room_membership_operations',
  'private_room_create_admission_authorization_reservations',
  'private_room_pending_self_removes'
]);

const REQUIRED_COLUMNS = Object.freeze({
  private_room_members: [
    'membership_event_id',
    'membership_generation',
    'membership_lifecycle_state',
    'membership_authority_operation_id',
    'admission_authorization_id',
    'owner_role_epoch'
  ],
  private_room_create_admission_authorization_reservations: ['mls_group_id'],
  private_room_membership_operations: ['expires_at']
});

export async function listMissingPrivateRoomMembershipSchema({ listExistingTables, listExistingColumns }) {
  const existingTables = await listExistingTables(REQUIRED_TABLES);
  const missingTables = REQUIRED_TABLES.filter((tableName) => !existingTables.has(tableName));
  const missingColumns = [];
  for (const [tableName, columnNames] of Object.entries(REQUIRED_COLUMNS)) {
    const existingColumns = await listExistingColumns(tableName, columnNames);
    for (const columnName of columnNames) {
      if (!existingColumns.has(columnName)) missingColumns.push(`${tableName}.${columnName}`);
    }
  }
  return { missingTables, missingColumns };
}

export async function assertPrivateRoomMembershipLockEpochContract(db) {
  let defaultValue = null;

  if (isPostgres()) {
    const column = await db
      .selectFrom('information_schema.columns')
      .select(['column_default'])
      .where('table_schema', '=', 'public')
      .where('table_name', '=', 'private_room_membership_mutation_locks')
      .where('column_name', '=', 'current_owner_role_epoch')
      .executeTakeFirst();
    defaultValue = column?.column_default ?? null;
  } else if (isSqlite()) {
    const rows = await sql.raw('PRAGMA table_info("private_room_membership_mutation_locks")').execute(db);
    const column = (rows.rows || []).find((row) => String(row.name) === 'current_owner_role_epoch');
    defaultValue = column?.dflt_value ?? null;
  }

  if (String(defaultValue) !== '1') {
    throw new Error(
      `database schema is not applied (private_room_membership_mutation_locks.current_owner_role_epoch default is ${defaultValue ?? 'missing'}, expected 1). Run database migrations before starting the server.`
    );
  }

  const staleRows = await db
    .selectFrom('private_room_membership_mutation_locks')
    .select(['room_id'])
    .where('current_owner_role_epoch', '<', 1)
    .limit(1)
    .execute();
  if (staleRows.length > 0) {
    throw new Error('database schema is not applied (private_room_membership_mutation_locks contains owner role epochs below 1). Run database migrations before starting the server.');
  }
}

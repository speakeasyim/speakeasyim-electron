import { initializeMigrationDatabase } from '../lib/sqliteFirstInstall.js';
import { acquireServingRuntimeGuard } from '../lib/servingRuntimeGuard.js';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { sql } from 'kysely';
import {
  enableOperationProtectedTableBarrier,
  initializeDatabase,
  getDb,
  isSqlite,
  getActualDbType,
  isPostgres
} from '../lib/kyselyDb.js';
import { runMigrations as runKyselyMigrations, getMigrationStatus, traceMigrationStage } from '../lib/kyselyMigrations.js';
import { planMigrationSnapshot, writeMigrationSnapshot, assertNoFailedMigration, completeMigrationAttempt, pruneMigrationSnapshots, recordFailedMigration } from '../lib/migrationSnapshot.js';
import { assertPrivateRoomMembershipLockEpochContract, listMissingPrivateRoomMembershipSchema } from '../lib/privateRoomMembership/schemaContract.js';
import { ensureEnvironmentLoaded } from '../lib/envBootstrap.js';

// Resolve paths ---------------------------------------------------------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const KYSELY_MIGRATIONS_DIR = path.resolve(__dirname, '../migrations/kysely');

async function applyCustomSchema() {
  console.info('➡️  Applying custom authorization schema using Kysely migrations…');
  
  try {
    // Run all pending Kysely migrations
    const results = await runKyselyMigrations({
      direction: 'up',
      migrationsPath: KYSELY_MIGRATIONS_DIR
    });
    
    if (results && results.length > 0) {
      console.info(`✅ Applied ${results.length} migration(s) successfully`);
    } else {
      console.info('✅ No new migrations to apply');
    }
  } catch (err) {
    console.error('❌ Failed to apply migrations:', err.message);
    throw err;
  }
}

const EXPECTED_TABLES = [
  'rooms',
  'permissions',
  'roles',
  'role_permissions',
  'user_role_scopes',
  'room_member_removals',
  'user_profiles',
  'user_display_labels',
  'invite_codes',
  'invite_code_redemptions',
  'audit_logs',
  'app_features',
  'chat_messages',
  'e2ee_conversation_groups',
  'e2ee_group_events',
  'e2ee_room_mls_members',
  'e2ee_device_mailbox'
];

const BOOT_REQUIRED_COLUMNS = {
  rooms: [
    'private_room_kind',
    'private_room_bootstrap_state',
  ],
  e2ee_group_events: [
    'admission_authorization_id'
  ],
  e2ee_conversation_external_join_attempts: [
    'admission_authorization_id'
  ],
  e2ee_conversation_create_attempts: [
    'admission_authorization_id'
  ]
};

function envTrue(val) {
  return String(val).toLowerCase() === 'true';
}

export async function schemaStatus() {
  const db = getDb();
  
  if (isPostgres()) {
    const result = await db
      .selectFrom('information_schema.tables')
      .select('table_name')
      .where('table_schema', '=', 'public')
      .where('table_name', 'in', EXPECTED_TABLES)
      .execute();

    return result.map((row) => row.table_name);
  }

  if (isSqlite()) {
    const result = await db
      .selectFrom('sqlite_master')
      .select('name')
      .where('type', '=', 'table')
      .where('name', 'in', EXPECTED_TABLES)
      .execute();

    return result.map((row) => row.name);
  }

  return [];
}

async function listExistingTables(tableNames) {
  const db = getDb();

  if (isPostgres()) {
    const rows = await db
      .selectFrom('information_schema.tables')
      .select('table_name')
      .where('table_schema', '=', 'public')
      .where('table_name', 'in', tableNames)
      .execute();
    return new Set(rows.map((row) => String(row.table_name)));
  }

  if (isSqlite()) {
    const rows = await db
      .selectFrom('sqlite_master')
      .select('name')
      .where('type', '=', 'table')
      .where('name', 'in', tableNames)
      .execute();
    return new Set(rows.map((row) => String(row.name)));
  }

  return new Set();
}

async function listExistingColumns(tableName, columnNames) {
  const db = getDb();

  if (isPostgres()) {
    const rows = await db
      .selectFrom('information_schema.columns')
      .select('column_name')
      .where('table_schema', '=', 'public')
      .where('table_name', '=', tableName)
      .where('column_name', 'in', columnNames)
      .execute();
    return new Set(rows.map((row) => String(row.column_name)));
  }

  if (isSqlite()) {
    const rows = await sql.raw(`PRAGMA table_info(${JSON.stringify(tableName)})`).execute(db);
    return new Set((rows.rows || []).map((row) => String(row.name)));
  }

  return new Set();
}

export async function assertBootSchemaReady() {
  const membershipSchema = await listMissingPrivateRoomMembershipSchema({ listExistingTables, listExistingColumns });
  const missingTables = membershipSchema.missingTables;

  const missingColumns = [];
  for (const [tableName, columnNames] of Object.entries(BOOT_REQUIRED_COLUMNS)) {
    const existingColumns = await listExistingColumns(tableName, columnNames);
    for (const columnName of columnNames) {
      if (!existingColumns.has(columnName)) {
        missingColumns.push(`${tableName}.${columnName}`);
      }
    }
  }

  missingColumns.push(...membershipSchema.missingColumns);
  if (missingTables.length > 0 || missingColumns.length > 0) {
    const details = [
      missingTables.length > 0 ? `missing tables: ${missingTables.join(', ')}` : null,
      missingColumns.length > 0 ? `missing columns: ${missingColumns.join(', ')}` : null
    ].filter(Boolean).join('; ');
    throw new Error(`Boot-required database schema is not applied (${details}). Run database migrations before starting the server.`);
  }

  await assertPrivateRoomMembershipLockEpochContract(getDb());
  console.info('✅ Boot-required database schema verified');
  enableOperationProtectedTableBarrier();
}

export async function runMigrations() {
  ensureEnvironmentLoaded();
  await assertNoFailedMigration();

  if (envTrue(process.env.SKIP_SQL_MIGRATIONS)) {
    console.warn('⚠️  SKIP_SQL_MIGRATIONS=true – skipping all SQL migrations');
    await initializeDatabase();
    await assertBootSchemaReady();
    return;
  }

  // Initialize database connection first
  await initializeMigrationDatabase({ migrationsPath: KYSELY_MIGRATIONS_DIR });
  
  // Check database configuration
  const dbType = process.env.DB_TYPE || 'postgres';
  
  if (dbType === 'postgres' && !process.env.DATABASE_URL) {
    console.warn('⚠️  DATABASE_URL is not defined – skipping Postgres migrations');
    await assertBootSchemaReady();
    return;
  }
  
  if (dbType === 'sqlite') {
    console.info(`📦 Using SQLite database at: ${process.env.SQLITE_PATH || './database.sqlite'}`);
  } else {
    console.info('🐘 Using PostgreSQL database');
  }

  // Determine current schema status -------------------------------------------------------------
  let existing;
  try {
    existing = await schemaStatus();
  } catch (err) {
    console.error('❌ Could not query schema state:', err);
    throw err;
  }

  const missing = EXPECTED_TABLES.filter(t => !existing.includes(t));
  const schemaMissingCompletely = existing.length === 0;

  // If no custom tables at all → fresh DB → run migrations automatically.
  if (schemaMissingCompletely) {
    console.info('🆕 No custom auth tables found – running full migrations…');
    await applyCustomSchema();
    await assertBootSchemaReady();
    return;
  }

  if (missing.length > 0) {
    console.warn('⚠️  Database schema is partially applied. Missing tables:', missing.join(', '));
  }
  const migrations = await traceMigrationStage('startup.migration-status', () => getMigrationStatus());
  const plan = planMigrationSnapshot(migrations, existing);
  const snapshot = plan.required
    ? await traceMigrationStage('startup.pre-migration-snapshot', () => writeMigrationSnapshot(plan))
    : null;
  let results;
  let phase = 'apply';
  try {
    results = await traceMigrationStage('startup.apply-pending', () => runKyselyMigrations({
      direction: 'up', migrationsPath: KYSELY_MIGRATIONS_DIR
    }));
    phase = 'verify';
    await traceMigrationStage('startup.assert-boot-schema', () => assertBootSchemaReady());
    phase = 'complete';
    if (snapshot) await completeMigrationAttempt(snapshot);
  } catch (error) {
    if (snapshot) {
      try { await recordFailedMigration(plan, error, snapshot, phase); } catch (recordError) {
        throw new AggregateError([error, recordError], 'Migration failed and its failure details could not be stored; the durable stop record remains');
      }
    }
    throw error;
  }
  if (snapshot) await pruneMigrationSnapshots(snapshot);
  console.info(results.length > 0 ? `✅ Applied ${results.length} pending migration(s)` : '✅ Schema is up-to-date – no migrations needed');
}

export async function runMigrationCommand(work) {
  ensureEnvironmentLoaded();
  await assertNoFailedMigration();
  await initializeMigrationDatabase({ migrationsPath: KYSELY_MIGRATIONS_DIR });
  const guard = await acquireServingRuntimeGuard({
    dialect: getActualDbType(),
    databaseUrl: process.env.DATABASE_URL,
    sqlitePath: process.env.SQLITE_PATH || './data/database.sqlite',
    onLockLost: error => {
      console.error('Migration stopped: this process no longer owns the database', error);
      process.exit(1);
    }
  });
  let result;
  try {
    result = await work();
  } catch (error) {
    try { await guard.release(); } catch (releaseError) {
      throw new AggregateError([error, releaseError], 'Migration command failed and its database ownership could not be released');
    }
    throw error;
  }
  await guard.release();
  return result;
}

function isDirectCliInvocation() {
  if (!process.argv[1]) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

// If executed directly (`node scripts/runMigrations.js`) run immediately.
if (isDirectCliInvocation()) {
  runMigrationCommand(runMigrations)
    .then(() => {
      console.log('✅ Migration process completed');
      process.exit(0);
    })
    .catch((err) => {
      console.error('❌ Migration process failed:', err);
      process.exit(1);
    });
}

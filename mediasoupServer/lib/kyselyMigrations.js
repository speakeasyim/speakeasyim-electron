import { Migrator, NO_MIGRATIONS, sql } from 'kysely';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { getDb, isPostgres, isSqlite, initializeDatabase } from './kyselyDb.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MIGRATIONS_PATH = path.resolve(__dirname, '../migrations/kysely');
const BETTER_AUTH_MIGRATIONS_PATH = path.resolve(__dirname, '../better-auth_migrations');
const migrationProviderCache = new Map();



export async function traceMigrationStage(operation, work, fileName = null) {
  const startedAt = performance.now();
  console.debug(`[migration-stage] ${JSON.stringify({ operation, phase: 'start', fileName, elapsedMs: 0 })}`);
  try {
    const result = await work();
    console.debug(`[migration-stage] ${JSON.stringify({ operation, phase: 'finish', fileName, elapsedMs: performance.now() - startedAt })}`);
    return result;
  } catch (error) {
    console.debug(`[migration-stage] ${JSON.stringify({ operation, phase: 'error', fileName, elapsedMs: performance.now() - startedAt })}`);
    throw error;
  }
}

function isMigrationFileName(fileName) {
  if (fileName.endsWith('.js')) {
    return true;
  }
  if (fileName.endsWith('.mjs')) {
    return true;
  }
  return false;
}







function migrationTraceEnabled() {
  return process.env.MIGRATION_TRACE === '1';
}

function wrapMigrationWithTrace(migrationName, migration) {
  if (!migrationTraceEnabled() || !migration || typeof migration.up !== 'function') {
    return migration;
  }
  return {
    ...migration,
    up: async (db) => {
      console.log(`[migration-trace] start ${migrationName}`);
      try {
        const result = await migration.up(db);
        console.log(`[migration-trace] finish ${migrationName}`);
        return result;
      } catch (error) {
        console.error(`[migration-trace] error ${migrationName}: ${error?.message || error}`);
        throw error;
      }
    }
  };
}



// Custom migration provider that can handle both SQL files and JS migrations
export class HybridMigrationProvider {
  constructor(migrationsPath) {
    this.migrationsPath = migrationsPath;
    this.migrationsPromise = null;
  }

  async getMigrations() {
    return traceMigrationStage('provider.resolve', async () => {
      if (!this.migrationsPromise) {
        this.migrationsPromise = this.loadMigrations().catch((error) => {
          this.migrationsPromise = null;
          throw error;
        });
      }

      return this.migrationsPromise;
    });
  }

  async loadMigrations() {
    const migrations = {};
    const rawFiles = await traceMigrationStage('provider.directory', () => fs.readdir(this.migrationsPath));

    // Sort files alphabetically to ensure consistent ordering.
    // Exclude files starting with '_' — those are helper modules, not migrations.
    const files = rawFiles
      .filter(f => !f.startsWith('_') && isMigrationFileName(f))
      .sort((a, b) => a.localeCompare(b));

    const sqlFiles = rawFiles.filter(f => f.endsWith('.sql'));
    if (sqlFiles.length > 0) {
      throw new Error(
        `Raw .sql migrations are not supported (every migration is a dialect-branching .js file): ${sqlFiles.join(', ')}`
      );
    }

    for (const fileName of files) {
      const migrationName = fileName.replace(/\.(m)?js$/, '');
      const filePath = path.join(this.migrationsPath, fileName);

      const migration = await traceMigrationStage('provider.import', () => import(pathToFileURL(filePath).href), fileName);
      migrations[migrationName] = wrapMigrationWithTrace(migrationName, migration);
    }

    return migrations;
  }
}

function getMigrationProvider(migrationsPath) {
  const resolvedPath = migrationsPath || DEFAULT_MIGRATIONS_PATH;
  let provider = migrationProviderCache.get(resolvedPath);

  if (!provider) {
    provider = new HybridMigrationProvider(resolvedPath);
    migrationProviderCache.set(resolvedPath, provider);
  }

  return provider;
}



const BETTER_AUTH_TABLES = new Set(['user', 'session', 'account', 'verification']);

async function readMigrationLedger(db) {
  const tables = isPostgres()
    ? (await sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`.execute(db)).rows.map(row => row.name)
    : (await sql`SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name`.execute(db)).rows.map(row => row.name);
  const ledger = tables.includes('kysely_migration')
    ? (await db.selectFrom('kysely_migration').select('name').orderBy('name').execute()).map(row => row.name)
    : [];
  const occupied = [];
  for (const table of tables) {
    if (table.startsWith('kysely_')) continue;
    if (BETTER_AUTH_TABLES.has(table) && !(await db.selectFrom(table).select(sql`1`.as('present')).limit(1).executeTakeFirst())) continue;
    occupied.push(table);
  }
  const database = isPostgres()
    ? `PostgreSQL database "${(await sql`SELECT current_database() AS name`.execute(db)).rows[0].name}"`
    : `SQLite database ${(await sql`PRAGMA database_list`.execute(db)).rows.find(row => row.name === 'main').file}`;
  return { ledger, occupied, database, tables };
}

export async function classifyMigrationLedger(db, migrationsPath) {
  return traceMigrationStage('ledger.classify', async () => {
    const migrations = await getMigrationProvider(migrationsPath).getMigrations();
    const names = Object.keys(migrations).sort();
    const { ledger, occupied, database, tables } = await readMigrationLedger(db);
    if (ledger.length === 0 && occupied.length === 0) return { kind: 'empty', database };
    const unexpected = ledger.filter((name, index) => name !== names[index]);
    if (ledger.length > 0 && unexpected.length === 0) {
      const baselineId = migrations[names[0]].BASELINE_ID;
      if (baselineId !== undefined) {
        const rows = tables.includes('speakeasy_baseline_identity')
          ? await db.selectFrom('speakeasy_baseline_identity').select('id').limit(2).execute()
          : [];
        if (rows.length !== 1 || rows[0].id !== baselineId) {
          throw Object.assign(new Error(`Speakeasy cannot use ${database}: its installed baseline identity does not match this server. It was created by a different Speakeasy server version. Nothing in it was changed.`),
            { code: 'MIGRATION_LEDGER_UNSUPPORTED', reason: 'baseline-identity-mismatch', database });
        }
      }
      return { kind: 'baseline', database };
    }
    const [reason, detail, listed] = ledger.length > 0
      ? ['unexpected-upgrades', 'it records upgrades this server does not expect', unexpected]
      : ['tables-without-upgrades', 'it holds tables and no upgrade record', occupied];
    throw Object.assign(new Error(`Speakeasy cannot use ${database}: ${detail} (${listed.length}, first ${listed[0]}). It was created by a different Speakeasy server version. Nothing in it was changed.`),
      { code: 'MIGRATION_LEDGER_UNSUPPORTED', reason, database, count: listed.length, first: listed[0] });
  });
}

// Create migrator instance
export async function createMigrator(migrationsPath) {
  // Ensure database is initialized before creating migrator
  await traceMigrationStage('database.initialize', () => initializeDatabase({ migrationsPath }));
  const db = getDb();


  const provider = getMigrationProvider(migrationsPath);

  return new Migrator({
    db,
    provider,
    // SQLite table-rebuild migrations need PRAGMA-level FK toggles that don't
    // take effect inside transactional DDL wrappers.
    disableTransactions: isSqlite()
  });
}

function splitSqlStatements(sqlText) {
  return sqlText
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

function makeCreateTableIdempotent(statement) {
  return statement.replace(/^(\s*create\s+table\s+)(?!if\s+not\s+exists)/i, '$1IF NOT EXISTS ');
}

async function loadBetterAuthSqlStatements() {
  const files = (await fs.readdir(BETTER_AUTH_MIGRATIONS_PATH))
    .filter((fileName) => fileName.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    throw new Error(`No Better Auth SQL migrations found in ${BETTER_AUTH_MIGRATIONS_PATH}`);
  }

  const statements = [];
  for (const fileName of files) {
    const sqlText = await fs.readFile(path.join(BETTER_AUTH_MIGRATIONS_PATH, fileName), 'utf8');
    statements.push(...splitSqlStatements(sqlText).map(makeCreateTableIdempotent));
  }
  return statements;
}

async function applyBetterAuthSchema(db) {
  const statements = await loadBetterAuthSqlStatements();
  for (const statement of statements) {
    await sql.raw(statement).execute(db);
  }
}



// Main migration runner
export async function runMigrations(options = {}) {
  const {
    direction = 'up',
    steps,
    target,
    migrationsPath
  } = options;

  if (direction !== 'up' && direction !== 'down') {
    throw new Error(`Unknown migration direction: ${direction}`);
  }
  if (steps !== undefined && (!Number.isSafeInteger(steps) || steps < 1)) {
    throw new Error('Migration steps must be a positive safe integer');
  }
  if (target !== undefined && target !== NO_MIGRATIONS
    && (typeof target !== 'string' || target.trim().length === 0)) {
    throw new Error('Migration target must be a non-empty migration name or NO_MIGRATIONS');
  }
  if (steps !== undefined && target !== undefined) {
    throw new Error('Migration steps and target cannot be combined');
  }

  await initializeDatabase({ migrationsPath });
  await classifyMigrationLedger(getDb(), migrationsPath);

  // Standard Kysely migration path only. If migration history is inconsistent,
  // fail loudly so the underlying state is repaired instead of bypassed.
  if (direction === 'up' && target === undefined && steps === undefined) {
    try {
      const migrator = await createMigrator(migrationsPath);
      await applyBetterAuthSchema(getDb());
      const result = await migrator.migrateToLatest();
      const { error, results } = result;

      if (error) {
        error.migrationName = results?.find(migration => migration.status === 'Error')?.migrationName ?? null;
        throw error;
      }

      if (results && results.length > 0) {
        for (const migration of results) {
          if (migration.status === 'Success') {
            console.log(`✅ Migration "${migration.migrationName}" was executed successfully`);
          } else if (migration.status === 'Error') {
            console.error(`❌ Migration "${migration.migrationName}" failed`);
          }
        }
      } else {
        console.log('✅ No migrations to run');
      }

      return results;
    } catch (err) {
      if (err?.message && err.message.includes('corrupted migrations')) {
        console.error('❌ Migration history is inconsistent; refusing resilient fallback.');
      }
      console.error('❌ Migration failed:', err);
      throw err;
    }
  }

  // For other cases (down, steps, target), use standard Kysely
  const migrator = await createMigrator(migrationsPath);
  if (direction === 'up') {
    await applyBetterAuthSchema(getDb());
  }
  let result;

  if (target !== undefined) {
    result = await migrator.migrateTo(target);
  } else if (steps !== undefined) {
    const migrations = await migrator.getMigrations();
    const executed = migrations.filter((migration) => migration.executedAt);
    const pending = migrations.filter((migration) => !migration.executedAt);
    let stepTarget;
    if (direction === 'up') {
      const targetIndex = Math.min(steps, pending.length) - 1;
      stepTarget = targetIndex >= 0
        ? pending[targetIndex].name
        : executed.at(-1)?.name ?? NO_MIGRATIONS;
    } else {
      const targetIndex = executed.length - steps - 1;
      stepTarget = targetIndex >= 0 ? executed[targetIndex].name : NO_MIGRATIONS;
    }
    result = await migrator.migrateTo(stepTarget);
  } else {
    result = await migrator.migrateDown();
  }

  const { error, results } = result;

  if (error) {
    console.error('❌ Migration failed:', error);
    error.migrationName = results?.find(migration => migration.status === 'Error')?.migrationName ?? null;
    throw error;
  }

  if (results && results.length > 0) {
    for (const migration of results) {
      if (migration.status === 'Success') {
        console.log(`✅ Migration "${migration.migrationName}" was executed successfully`);
      } else if (migration.status === 'Error') {
        console.error(`❌ Migration "${migration.migrationName}" failed`);
      }
    }
  } else {
    console.log('✅ No migrations to run');
  }

  return results;
}

// Helper to get migration status
export async function getMigrationStatus() {
  const migrator = await createMigrator();
  const ledger = await classifyMigrationLedger(getDb());
  console.log(`📋 Migration ledger: ${ledger.kind} (${ledger.database})`);
  const migrations = await traceMigrationStage('status.acquire-migrations', () => migrator.getMigrations());
  
  console.log('📋 Migration Status:');
  for (const migration of migrations) {
    const status = migration.executedAt ? '✅ Executed' : '⏳ Pending';
    console.log(`  ${status} - ${migration.name}`);
  }
  
  return migrations;
}

import fs from 'node:fs';
import path from 'node:path';
import { ensureEnvironmentLoaded } from '../lib/envBootstrap.js';
import { initializeDatabase, closeDatabase, isSqlite } from '../lib/kyselyDb.js';
import { getMigrationStatus } from '../lib/kyselyMigrations.js';
import { schemaStatus } from './runMigrations.js';
import { planMigrationSnapshot, assertNoFailedMigration, assertMigrationSnapshotCapability } from '../lib/migrationSnapshot.js';

try {
  ensureEnvironmentLoaded();
  await assertNoFailedMigration();
  const missingSqlite = process.env.DB_TYPE === 'sqlite' && process.env.SQLITE_PATH !== ':memory:'
    && !fs.existsSync(path.resolve(process.env.SQLITE_PATH || './data/database.sqlite'));
  if (missingSqlite) {
    console.info(`MIGRATION_SNAPSHOT_PREFLIGHT=${JSON.stringify({ dialect: 'sqlite', pending: 0, snapshotRequired: false, directory: null })}`);
  } else {
    await initializeDatabase();
    const existing = await schemaStatus();
    const migrations = await getMigrationStatus();
    const plan = planMigrationSnapshot(migrations, existing);
    const directory = plan.required ? await assertMigrationSnapshotCapability() : null;
    console.info(`MIGRATION_SNAPSHOT_PREFLIGHT=${JSON.stringify({ dialect: isSqlite() ? 'sqlite' : 'postgres', pending: plan.pending.length, snapshotRequired: plan.required, directory })}`);
  }
} catch (error) {
  console.error(`${error.code ?? 'MIGRATION_SNAPSHOT_PREFLIGHT_FAILED'}: ${error.message}`);
  process.exitCode = 1;
} finally {
  await closeDatabase();
}

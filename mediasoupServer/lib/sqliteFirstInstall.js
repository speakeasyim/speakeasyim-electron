import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { initializeDatabase } from './kyselyDb.js';
import { acquireSqliteDatabaseExclusion } from './sqliteDatabaseExclusion.js';
import { ensureEnvironmentLoaded } from './envBootstrap.js';

function syncPath(filePath, flags) {
  const descriptor = fs.openSync(filePath, flags);
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

async function buildDatabase(sqlitePath) {
  const runner = new URL('../scripts/runMigrations.js', import.meta.url).href;
  const database = new URL('./kyselyDb.js', import.meta.url).href;
  const source = `process.once('disconnect', () => process.exit(1));
    const { runMigrationCommand, runMigrations } = await import(${JSON.stringify(runner)});
    const { closeDatabase } = await import(${JSON.stringify(database)});
    try { await runMigrationCommand(runMigrations); } finally { await closeDatabase(); }
    process.removeAllListeners('disconnect');
    process.disconnect();`;
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      env: { ...process.env, SQLITE_PATH: sqlitePath },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`SQLite first install failed (${signal ?? code}); the database was not published`));
    });
  });
}

export async function initializeMigrationDatabase({ migrationsPath } = {}) {
  ensureEnvironmentLoaded();
  if (process.env.DB_TYPE === 'sqlite' && process.env.SQLITE_PATH !== ':memory:') {
    const target = path.resolve(process.env.SQLITE_PATH || './data/database.sqlite');
    const stagingDirectory = `${target}.first-install`;
    if (!fs.existsSync(target) || fs.existsSync(stagingDirectory)) {
      const exclusion = acquireSqliteDatabaseExclusion(target, { restore: true });
      let ownsStaging = fs.existsSync(stagingDirectory);
      const errors = [];
      try {
        if (!fs.existsSync(target)) {
          fs.rmSync(stagingDirectory, { recursive: true, force: true });
          fs.mkdirSync(stagingDirectory, { mode: 0o700 });
          ownsStaging = true;
          const stagingPath = path.join(stagingDirectory, `${randomUUID()}.sqlite`);
          fs.closeSync(fs.openSync(stagingPath, 'wx', 0o600));
          await buildDatabase(stagingPath);
          syncPath(stagingPath, 'r+');
          if (fs.existsSync(target)) throw new Error('SQLite first install target appeared before publication');
          fs.renameSync(stagingPath, target);
          if (process.platform !== 'win32') syncPath(path.dirname(target), 'r');
        }
      } catch (error) { errors.push(error); }
      finally {
        if (ownsStaging) {
          try { fs.rmSync(stagingDirectory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
        }
        try { exclusion.release(); } catch (error) { errors.push(error); }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'SQLite first install or cleanup failed');
    }
  }
  return await initializeDatabase({ migrationsPath });
}

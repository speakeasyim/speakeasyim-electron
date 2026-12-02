import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { Client } from 'pg';
import { getDb, getPostgresConnectionOptions, isSqlite, isPostgres, sql } from './kyselyDb.js';
import { sanitizeData } from './dataSanitizer.js';
import { acquireSqliteDatabaseExclusion } from './sqliteDatabaseExclusion.js';
import { isUnsupportedDirectoryFsync } from './selfHosted/stateStore.js';
import { readMigrationSnapshotReceipt, validateMigrationSnapshotReceipt, readWindowsUpgradeSnapshotRetention } from './migrationSnapshotReceipt.js';

const execute = promisify(execFile);
const requireServerModule = createRequire(import.meta.url);
function loadSqliteDatabase() { return requireServerModule('better-sqlite3'); }
const quoteShell = value => `'${String(value).replace(/'/gu, `'"'"'`)}'`;
const quotePowerShell = value => `'${String(value).replace(/['\u2018\u2019\u201A\u201B]/gu, '$&$&')}'`;

export function snapshotRestoreCommand(platform, argv) {
  return platform === 'win32' ? `& ${argv.map(quotePowerShell).join(' ')}` : argv.map(quoteShell).join(' ');
}

function sanitizedCause(error, secret = process.env.DATABASE_URL) {
  let detail = String(error.stderr || error.message);
  if (typeof secret === 'string' && secret) {
    detail = detail.replaceAll(secret, '[REDACTED]');
    if (URL.canParse(secret)) {
      const password = new URL(secret).password;
      if (password) detail = detail.replaceAll(decodeURIComponent(password), '[REDACTED]');
    }
  }
  return sanitizeData(detail);
}

function snapshotError(code, error) {
  const detail = sanitizedCause(error);
  const message = code === 'MIGRATION_SNAPSHOT_UNAVAILABLE'
    ? `Upgrade stopped before any migration: the database backup cannot be written (${detail}). No migrations were run. Fix backup storage, then retry.`
    : `Upgrade stopped because the database backup did not complete (${detail}). No migrations were run. Check backup storage and database access, then retry deployment.`;
  return Object.assign(new Error(message), { code });
}

export function planMigrationSnapshot(migrations, existingTables) {
  const executed = migrations.filter(migration => migration.executedAt);
  const pending = migrations.filter(migration => !migration.executedAt).map(migration => migration.name);
  return { required: existingTables.length > 0 && pending.length > 0, lastExecuted: executed.at(-1)?.name ?? null, pending };
}

export function migrationSnapshotDirectory({ required = true } = {}) {
  if (process.env.DB_TYPE === 'sqlite') return path.join(path.dirname(path.resolve(process.env.SQLITE_PATH || './data/database.sqlite')), 'migration-snapshots');
  const directory = process.env.MIGRATION_SNAPSHOT_DIR;
  if (!directory && !required) return null;
  if (!directory || !path.isAbsolute(directory)) throw new Error('MIGRATION_SNAPSHOT_DIR must be an absolute path');
  return directory;
}

export function postgresEnvironment(databaseUrl, rootCert = process.env.PGSSLROOTCERT) {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL must use PostgreSQL');
  if (['host', 'port', 'user', 'password', 'database'].some(key => url.searchParams.has(key))) {
    throw new Error('DATABASE_URL connection identity must use the URL authority and path, not query parameters');
  }
  const { ssl } = new Client(getPostgresConnectionOptions(databaseUrl, { rootCert })).connectionParameters;
  const sslmode = ssl === false ? 'disable' : ssl.rejectUnauthorized === false ? 'require'
    : typeof ssl.checkServerIdentity === 'function' ? 'verify-ca' : 'verify-full';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/u.test(key)));
  return { ...env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: sslmode,
    ...(rootCert ? { PGSSLROOTCERT: rootCert } : {}),
    ...Object.fromEntries(['sslrootcert', 'sslcert', 'sslkey'].filter(key => url.searchParams.has(key))
      .map(key => [`PG${key.toUpperCase()}`, url.searchParams.get(key)])) };
}

const SQLITE_SNAPSHOT_SPACE_FACTOR = 2n;
const SQLITE_SNAPSHOT_RETENTION_COUNT = 3;

async function measureMigrationSnapshotSpace() {
  if (!isSqlite() && !isPostgres()) throw new Error('Unsupported database dialect');
  const directory = migrationSnapshotDirectory();
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.access(directory, constants.W_OK);
  let requiredBytes;
  if (isSqlite()) {
    const source = path.resolve(process.env.SQLITE_PATH || './data/database.sqlite');
    const main = await fs.stat(source);
    let walBytes = 0;
    try { walBytes = (await fs.stat(`${source}-wal`)).size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    requiredBytes = SQLITE_SNAPSHOT_SPACE_FACTOR * (BigInt(main.size) + BigInt(walBytes));
  } else {
    const result = await sql`SELECT pg_database_size(current_database()) AS bytes, current_setting('server_version_num') AS version`.execute(getDb());
    requiredBytes = BigInt(result.rows[0].bytes);
    const { stdout } = await execute('pg_dump', ['--version'], { env: postgresEnvironment(process.env.DATABASE_URL) });
    const major = Number(stdout.match(/\b(\d+)\./u)?.[1]);
    if (!major || major < Math.floor(Number(result.rows[0].version) / 10000)) throw new Error('pg_dump major is older than the PostgreSQL server');
    await execute('pg_restore', ['--version'], { env: postgresEnvironment(process.env.DATABASE_URL) });
  }
  const storage = await fs.statfs(directory, { bigint: true });
  return { directory, requiredBytes, availableBytes: storage.bavail * storage.bsize };
}

export async function assertMigrationSnapshotCapability() {
  let space;
  try { space = await measureMigrationSnapshotSpace(); } catch (error) { throw snapshotError('MIGRATION_SNAPSHOT_UNAVAILABLE', error); }
  if (space.availableBytes < space.requiredBytes) {
    throw Object.assign(new Error(`Upgrade stopped before any migration: the database backup folder ${space.directory} needs ${space.requiredBytes} bytes free and has ${space.availableBytes}. No migrations were run and nothing was deleted. Free space on that drive, then retry.`), { code: 'MIGRATION_SNAPSHOT_UNAVAILABLE' });
  }
  return space.directory;
}

async function savedConnectionFile() {
  const { isSelfHostedMode, getSelfHostedRuntimePaths } = await import('./selfHostedRuntimePaths.js');
  const { SERVER_ENV_FILE } = await import('./envBootstrap.js');
  if (process.env.SELFHOST_SETUP_MODE === 'cloud') {
    const envFile = process.env.SELFHOST_ENV_FILE;
    if (!envFile || !path.isAbsolute(envFile)) throw new Error('SELFHOST_ENV_FILE must be an absolute path');
    return envFile;
  }
  return isSelfHostedMode() ? getSelfHostedRuntimePaths().envFilePath : SERVER_ENV_FILE;
}

export async function writeMigrationSnapshot(plan) {
  const directory = await assertMigrationSnapshotCapability();
  let ownedTarget;
  let ownedReceipt;
  let ownedAttempt;
  try {
    const dialect = isSqlite() ? 'sqlite' : 'postgres';
    const target = path.join(directory, `${new Date().toISOString().replaceAll(':', '-')}-${crypto.randomUUID()}.${isSqlite() ? 'sqlite' : 'dump'}`);
    const tables = await getDb().introspection.getTables({ withInternalKyselyTables: true });
    const executedCount = tables.some(table => table.name === 'kysely_migration')
      ? Number((await getDb().selectFrom('kysely_migration').select(eb => eb.fn.countAll().as('count')).executeTakeFirstOrThrow()).count)
      : 0;
    const reserved = await fs.open(target, 'wx', 0o600);
    ownedTarget = target;
    await reserved.close();
    let verification;
    let restore;
    let source;
    if (isSqlite()) {
      await sql`VACUUM INTO ${target}`.execute(getDb());
      const copy = new (loadSqliteDatabase())(target, { readonly: true, fileMustExist: true });
      try {
        if (copy.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('Snapshot integrity_check failed');
        if (copy.pragma('foreign_key_check').length !== 0) throw new Error('Snapshot foreign_key_check failed');
        const hasLedger = copy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kysely_migration'").get();
        const count = hasLedger ? copy.prepare('SELECT COUNT(*) AS count FROM kysely_migration').get().count : 0;
        if (count !== executedCount) throw new Error('Snapshot migration count does not match executed count');
      } finally { copy.close(); }
      verification = 'integrity_check=ok';
      restore = snapshotRestoreCommand(process.platform, [process.execPath, path.resolve(import.meta.dirname, '../scripts/restoreMigrationSnapshot.js'), `${target}.json`, path.resolve(process.env.SQLITE_PATH || './data/database.sqlite')]);
    } else {
      const env = postgresEnvironment(process.env.DATABASE_URL);
      await execute('pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--file', target], { env });
      await execute('pg_restore', ['--list', target], { env });
      verification = 'pg_restore --list ok';
      source = { host: env.PGHOST, port: env.PGPORT, database: env.PGDATABASE, user: env.PGUSER };
      restore = snapshotRestoreCommand(process.platform, [process.execPath, path.resolve(import.meta.dirname, '../scripts/restoreMigrationSnapshot.js'), `${target}.json`, await savedConnectionFile()]);
    }
    await fs.chmod(target, 0o600);
    await syncFile(target);
    await syncDirectory(directory);
    const { bytes, sha256 } = await fileDigest(target);
    const receipt = { schemaVersion: 1, dialect, createdAt: new Date().toISOString(), file: target, bytes,
      sha256, lastExecutedMigration: plan.lastExecuted,
      pendingMigrations: plan.pending, verification, restore, ...(dialect === 'postgres' ? { source } : {}) };
    validateMigrationSnapshotReceipt(receipt);
    const receiptPath = `${target}.json`;
    const receiptFile = await fs.open(receiptPath, 'wx', 0o600);
    ownedReceipt = receiptPath;
    try {
      await beginMigrationAttempt(plan, { ...receipt, receiptPath });
      ownedAttempt = path.join(directory, 'migration-failed.json');
      await receiptFile.writeFile(`${JSON.stringify(receipt, null, 2)}\n`);
      await receiptFile.sync();
    } finally {
      await receiptFile.close();
    }
    await syncDirectory(directory);
    console.info(`Database backup written: ${target} (${receipt.bytes} bytes)`);
    return { ...receipt, receiptPath };
  } catch (error) {
    const cleanup = await Promise.allSettled([ownedAttempt, ownedReceipt, ownedTarget].filter(Boolean).map(file => fs.rm(file, { force: true })));
    const failures = cleanup.filter(result => result.status === 'rejected').map(result => sanitizedCause(result.reason));
    if (failures.length > 0) throw snapshotError('MIGRATION_SNAPSHOT_FAILED', new Error(`${sanitizedCause(error)}; snapshot cleanup failed: ${failures.join('; ')}`));
    throw snapshotError('MIGRATION_SNAPSHOT_FAILED', error);
  }
}

export async function assertNoFailedMigration() {
  let directory;
  try { directory = migrationSnapshotDirectory({ required: false }); } catch (error) { throw snapshotError('MIGRATION_SNAPSHOT_UNAVAILABLE', error); }
  if (directory === null) return;
  const recordPath = path.join(directory, 'migration-failed.json');
  let record;
  try { record = JSON.parse(await fs.readFile(recordPath, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code === 'ENOTDIR') throw snapshotError('MIGRATION_SNAPSHOT_UNAVAILABLE', error);
    throw Object.assign(new Error(`Server stopped: the upgrade stop record ${recordPath} cannot be read (${sanitizedCause(error)}). No further migrations will run. Repair the record and inspect the database backup before retrying.`, { cause: error }), { code: 'MIGRATION_FAILED_STOPPED' });
  }
  const stage = record.phase === 'apply' ? `migration ${record.migration}` : `phase ${record.phase}`;
  throw Object.assign(new Error(`Server stopped: the last upgrade ${record.state === 'in-progress' ? 'did not complete' : 'failed'} during ${stage}. No further migrations will run. Restore the backup ${record.file} with: ${record.restore}, or repair the cause, then remove ${recordPath} to allow the upgrade to run again.`), { code: 'MIGRATION_FAILED_STOPPED' });
}

async function syncFile(file) {
  const handle = await fs.open(file, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function fileDigest(file) {
  const digest = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    digest.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: digest.digest('hex') };
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } catch (error) {
    if (!isUnsupportedDirectoryFsync(error, process.platform)) throw error;
  } finally { await handle.close(); }
}

export async function beginMigrationAttempt(plan, snapshot) {
  const directory = path.dirname(snapshot.file);
  const recordPath = path.join(directory, 'migration-failed.json');
  const record = { migration: `unresolved pending plan (${plan.pending.join(', ')})`, pendingMigrations: plan.pending,
    error: 'Migration attempt did not complete', receiptPath: snapshot.receiptPath, file: snapshot.file, restore: snapshot.restore,
    timestamp: new Date().toISOString(), state: 'in-progress', phase: 'apply' };
  const handle = await fs.open(recordPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
      await handle.sync();
    } finally { await handle.close(); }
    await syncDirectory(directory);
  } catch (error) {
    try { await fs.unlink(recordPath); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Migration attempt creation and cleanup failed');
    }
    throw error;
  }
}

export async function completeMigrationAttempt(snapshot) {
  const directory = path.dirname(snapshot.file);
  await fs.unlink(path.join(directory, 'migration-failed.json'));
  await syncDirectory(directory);
}

async function sqliteSnapshotFiles(directory) {
  return (await fs.readdir(directory)).filter(name => name.endsWith('.sqlite')
    && !name.endsWith('.startup-restore-lock.sqlite') && !name.endsWith('.serving-runtime-lock.sqlite'))
    .sort().map(name => path.join(directory, name));
}

let migrationSnapshotPruningStatus = null;

export async function getMigrationSnapshotPruningStatus() {
  if (migrationSnapshotPruningStatus !== null) return structuredClone(migrationSnapshotPruningStatus);
  const outcome = { status: 'not-run', failures: [], pruned: [] };
  let file;
  try {
    const directory = migrationSnapshotDirectory({ required: false });
    if (directory === null) return outcome;
    file = path.join(directory, 'pruning-status.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!['complete', 'incomplete'].includes(saved.status) || !Array.isArray(saved.failures) || !Array.isArray(saved.pruned)
      || saved.pruned.some(entry => typeof entry !== 'string')
      || saved.failures.some(entry => !entry || ['file', 'code', 'error'].some(key => typeof entry[key] !== 'string'))) {
      throw new TypeError('Invalid database backup cleanup status');
    }
    return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') reportSnapshotPruningFailure(outcome, file ?? 'backup directory', error);
    return outcome;
  }
}

function reportSnapshotPruningFailure(outcome, file, error) {
  const failure = { file, code: error.code ?? 'MIGRATION_SNAPSHOT_PRUNE_FAILED', error: sanitizedCause(error) };
  outcome.failures.push(failure);
  outcome.status = 'incomplete';
  console.warn(`Database backup cleanup incomplete: ${file} (${failure.code}: ${failure.error}). Retained files will be retried after the next successful upgrade.`);
}

export async function pruneMigrationSnapshots(snapshot, retainedDirectories) {
  if (snapshot.dialect !== 'sqlite') return { status: 'not-applicable', failures: [], pruned: [] };
  const outcome = { status: 'complete', failures: [], pruned: [] };
  try { await pruneSqliteMigrationSnapshots(snapshot, outcome, retainedDirectories); } catch (error) {
    reportSnapshotPruningFailure(outcome, path.dirname(snapshot.file), error);
  }
  const directory = path.dirname(snapshot.file);
  const reportPath = path.join(directory, 'pruning-status.json');
  const updatePath = path.join(directory, `pruning-status-${crypto.randomUUID()}.json`);
  let reportFile = updatePath;
  try {
    const handle = await fs.open(updatePath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(outcome)}\n`);
      await handle.sync();
    } finally { await handle.close(); }
    reportFile = reportPath;
    await fs.rename(updatePath, reportPath);
    reportFile = directory;
    await syncDirectory(directory);
  } catch (error) {
    reportSnapshotPruningFailure(outcome, reportFile, error);
  }
  migrationSnapshotPruningStatus = outcome;
  return structuredClone(outcome);
}

async function pruneSqliteMigrationSnapshots(snapshot, outcome, retainedDirectories = readWindowsUpgradeSnapshotRetention(process.env.SPEAKEASY_APP_ROOT)) {
  const directory = path.dirname(snapshot.file);
  if (retainedDirectories.includes(directory)) return;
  const verified = [];
  for (const file of await sqliteSnapshotFiles(directory)) {
    try {
      const receiptPath = `${file}.json`;
      const receipt = readMigrationSnapshotReceipt(receiptPath);
      if (receipt.dialect !== 'sqlite' || receipt.file !== file) {
        throw new Error('A verified SQLite snapshot receipt is required');
      }
      for (const entry of [file, receiptPath]) {
        const stat = await fs.lstat(entry);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Snapshot and receipt must be regular, singly linked files');
      }
      const digest = await fileDigest(file);
      if (digest.bytes !== receipt.bytes || digest.sha256 !== receipt.sha256) throw new Error('Snapshot receipt digest does not match');
      const database = new (loadSqliteDatabase())(file, { readonly: true, fileMustExist: true });
      try {
        if (database.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('Snapshot integrity_check failed');
        if (database.pragma('foreign_key_check').length !== 0) throw new Error('Snapshot foreign_key_check failed');
      } finally { database.close(); }
      verified.push({ ...receipt, receiptPath });
    } catch (error) {
      reportSnapshotPruningFailure(outcome, file, error);
    }
  }
  if (!verified.some(receipt => receipt.file === snapshot.file)) return;
  verified.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.file.localeCompare(right.file));
  const excess = Math.max(0, verified.length - SQLITE_SNAPSHOT_RETENTION_COUNT);
  for (const receipt of verified.filter(entry => entry.file !== snapshot.file).slice(0, excess)) {
    let file = receipt.file;
    try {
      await fs.unlink(file);
      outcome.pruned.push(file);
      console.info(`Database backup pruned: ${file} (${receipt.bytes} bytes; receipt digest ${receipt.sha256})`);
      file = receipt.receiptPath;
      await fs.unlink(file);
      file = directory;
      await syncDirectory(directory);
    } catch (error) {
      reportSnapshotPruningFailure(outcome, file, error);
    }
  }
}

export async function recordFailedMigration(plan, error, snapshot, phase) {
  if (!['apply', 'verify', 'complete'].includes(phase)) throw new TypeError('Migration failure phase must be apply, verify or complete');
  const directory = path.dirname(snapshot.file);
  const record = { phase, migration: phase === 'apply' ? error.migrationName ?? `unresolved pending plan (${plan.pending.join(', ')})` : null,
    pendingMigrations: plan.pending, error: sanitizedCause(error), code: error.code ?? null,
    state: 'failed',
    receiptPath: snapshot.receiptPath, file: snapshot.file, restore: snapshot.restore, timestamp: new Date().toISOString() };
  await writeMigrationStopRecord(directory, record);
}



async function writeMigrationStopRecord(directory, record) {
  const recordPath = path.join(directory, 'migration-failed.json');
  const updatePath = path.join(directory, `migration-failed-${crypto.randomUUID()}.json`);
  const handle = await fs.open(updatePath, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
    await handle.sync();
  } finally { await handle.close(); }
  await fs.rename(updatePath, recordPath);
  await syncDirectory(directory);
}

function updateValueDigest(hash, value) {
  if (value === null) hash.update('n');
  else if (typeof value === 'bigint') hash.update(`i${value};`);
  else if (typeof value === 'number') {
    const real = Buffer.alloc(8);
    real.writeDoubleBE(value);
    hash.update('r');
    hash.update(real);
  } else if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8');
    hash.update(`s${text.length}:`);
    hash.update(text);
  } else if (Buffer.isBuffer(value)) {
    hash.update(`b${value.length}:`);
    hash.update(value);
  } else throw new TypeError(`Unsupported SQLite value ${typeof value}`);
}

function sqliteDigests(database, label) {
  if (database.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error(`${label} integrity_check failed`);
  if (database.pragma('foreign_key_check').length !== 0) throw new Error(`${label} foreign_key_check failed`);
  const schema = database.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
  const tables = schema.filter(entry => entry.type === 'table').map(({ name }) => {
    const statement = database.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).raw(true).safeIntegers(true);
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify(statement.columns().map(column => column.name)));
    let rows = 0;
    for (const row of statement.iterate()) {
      rows += 1;
      for (const value of row) updateValueDigest(hash, value);
    }
    return { name, rows, sha256: hash.digest('hex') };
  });
  return { schema, tables };
}

export async function restoreSqliteMigrationSnapshot(receiptPath, destination) {
  const exclusion = acquireSqliteDatabaseExclusion(destination, { restore: true });
  try {
    return await restoreSqliteSnapshotUnderExclusion(receiptPath, destination);
  } finally { exclusion.release(); }
}

async function restoreSqliteSnapshotUnderExclusion(receiptPath, destination) {
  const receipt = readMigrationSnapshotReceipt(receiptPath);
  if (receipt.dialect !== 'sqlite') throw new Error('A SQLite snapshot receipt is required');
  const target = await fs.realpath(destination);
  if (target === await fs.realpath(receipt.file)) throw new Error('Snapshot and restore destination must differ');
  const targetStat = await fs.lstat(target);
  if (!targetStat.isFile() || targetStat.nlink !== 1) throw new Error('Restore requires a regular, singly linked database file');
  const source = await fileDigest(receipt.file);
  if (source.bytes !== receipt.bytes || source.sha256 !== receipt.sha256) throw new Error('Snapshot receipt digest does not match');
  const snapshot = new (loadSqliteDatabase())(receipt.file, { readonly: true, fileMustExist: true });
  let expected;
  try { expected = sqliteDigests(snapshot, 'Snapshot'); } finally { snapshot.close(); }
  const storage = await fs.statfs(path.dirname(target), { bigint: true });
  const freeBytes = storage.bavail * storage.bsize;
  if (freeBytes < BigInt(receipt.bytes)) throw new Error(`Restore needs ${receipt.bytes} bytes free beside ${target} and has ${freeBytes}. Nothing was moved.`);
  const archive = `${target}.before-restore-${crypto.randomUUID()}`;
  await fs.mkdir(archive, { mode: 0o700 });
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { await fs.rename(`${target}${suffix}`, path.join(archive, `${path.basename(target)}${suffix}`)); }
      catch (error) { if (suffix === '' || error.code !== 'ENOENT') throw error; }
    }
    await syncDirectory(archive);
    await syncDirectory(path.dirname(target));
    const restored = await fs.open(target, 'wx', 0o600);
    try {
      await restored.writeFile(createReadStream(receipt.file));
      await restored.sync();
    } finally { await restored.close(); }
    await syncDirectory(path.dirname(target));
    const actual = await fileDigest(target);
    if (actual.bytes !== receipt.bytes || actual.sha256 !== receipt.sha256) throw new Error('Restored database digest does not match the snapshot');
    const database = new (loadSqliteDatabase())(target, { readonly: true, fileMustExist: true });
    try {
      if (JSON.stringify(sqliteDigests(database, 'Restored database')) !== JSON.stringify(expected)) throw new Error('Restored rows do not match the snapshot');
    } finally { database.close(); }
  } catch (error) {
    throw new Error(`Restore stopped after the original database files were moved to ${archive}: ${error.message}`, { cause: error });
  }
  const remainingSnapshots = (await sqliteSnapshotFiles(path.dirname(receipt.file))).filter(file => file !== target);
  return { destination: target, archive, verification: 'integrity_check=ok; foreign_key_check=ok; snapshot rows match', remainingSnapshots };
}

const quotePostgresIdentifier = value => `"${value.replaceAll('"', '""')}"`;

function postgresSnapshotObjects(list) {
  const entries = [];
  for (const line of list.split('\n')) {
    if (/^\d+; \d+ \d+ (TABLE DATA|TABLE ATTACH|SEQUENCE SET|SEQUENCE OWNED BY) /u.test(line)) continue;
    const match = /^\d+; \d+ \d+ (TABLE|SEQUENCE|VIEW|MATERIALIZED VIEW|FOREIGN TABLE|FUNCTION|PROCEDURE|AGGREGATE|TYPE|DOMAIN) (\S+) (.*)$/u.exec(line);
    if (match) entries.push({ kind: match[1], schema: match[2], description: `${match[1]} ${match[2]} ${match[3]}` });
  }
  return entries;
}

async function postgresOwnedObjects(client, schemas) {
  const { rows } = await client.query(`
    SELECT CASE c.relkind WHEN 'r' THEN 'TABLE' WHEN 'p' THEN 'TABLE' WHEN 'v' THEN 'VIEW'
      WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' END AS kind,
      n.nspname AS schema, c.relname AS name, quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS target,
      pg_get_userbyid(c.relowner) AS owner
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','S','f') AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      AND n.nspname = ANY($1::text[]) AND NOT EXISTS
      (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    UNION ALL
    SELECT CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END,
      n.nspname, p.proname || '(' || oidvectortypes(p.proargtypes) || ')',
      quote_ident(n.nspname) || '.' || quote_ident(p.proname) || '(' || oidvectortypes(p.proargtypes) || ')',
      pg_get_userbyid(p.proowner)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND n.nspname = ANY($1::text[])
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    SELECT CASE t.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END,
      n.nspname, t.typname, quote_ident(n.nspname) || '.' || quote_ident(t.typname), pg_get_userbyid(t.typowner)
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_class c ON c.oid = t.typrelid
    WHERE t.typtype IN ('e','d','c') AND (t.typrelid = 0 OR c.relkind = 'c')
      AND t.typowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND n.nspname = ANY($1::text[])
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    ORDER BY kind, schema, name`, [schemas]);
  return rows;
}

export async function restorePostgresMigrationSnapshot(receiptPath, savedEnvFile) {
  let savedUrl;
  try {
    const receipt = readMigrationSnapshotReceipt(receiptPath);
    if (receipt.dialect !== 'postgres') throw new Error('A PostgreSQL snapshot receipt is required');
    const digest = await fileDigest(receipt.file);
    if (digest.bytes !== receipt.bytes || digest.sha256 !== receipt.sha256) throw new Error('Snapshot receipt digest does not match');
    let saved;
    const { default: dotenv } = await import('dotenv');
    try { saved = dotenv.parse(await fs.readFile(savedEnvFile, 'utf8')); } catch (error) {
      throw new Error(`Restore refused: the saved connection file ${savedEnvFile} cannot be read (${error.code}). Nothing was restored.`);
    }
    savedUrl = saved.DATABASE_URL;
    if (saved.DB_TYPE !== 'postgres' || !savedUrl) throw new Error(`Restore refused: ${savedEnvFile} must contain DB_TYPE=postgres and DATABASE_URL. Nothing was restored.`);
    const rootCert = saved.PGSSLROOTCERT ?? null;
    const env = postgresEnvironment(savedUrl, rootCert);
    const source = { host: env.PGHOST, port: env.PGPORT, database: env.PGDATABASE, user: env.PGUSER };
    if (Object.keys(source).some(key => source[key] !== receipt.source[key])) {
      throw new Error(`Restore refused: ${savedEnvFile} connects to database ${source.database} on ${source.host}:${source.port} as ${source.user}, but the backup ${receipt.file} was taken from database ${receipt.source.database} on ${receipt.source.host}:${receipt.source.port} as ${receipt.source.user}. Nothing was restored.`);
    }
    const { stdout } = await execute('pg_restore', ['--list', receipt.file], { env });
    const entries = postgresSnapshotObjects(stdout);
    const schemas = [...new Set(entries.map(entry => entry.schema))];
    const expected = new Set(entries.map(entry => entry.description));
    const client = new Client(getPostgresConnectionOptions(savedUrl, { rootCert }));
    try {
      await client.connect();
      const size = await client.query('SELECT pg_database_size(current_database()) AS bytes');
      const storage = await fs.statfs(path.dirname(receipt.file), { bigint: true });
      if (BigInt(size.rows[0].bytes) > storage.bavail * storage.bsize) throw new Error(`Restore refused: not enough free space beside ${receipt.file} to save the current database. Nothing was restored.`);
      const archive = `${receipt.file}.before-restore-${crypto.randomUUID()}.dump`;
      let reserved = false;
      try {
        const handle = await fs.open(archive, 'wx', 0o600);
        reserved = true;
        await handle.close();
        await execute('pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--file', archive], { env });
        await execute('pg_restore', ['--list', archive], { env });
        await syncFile(archive);
        await syncDirectory(path.dirname(archive));
      } catch (error) {
        let cleanup = '';
        if (reserved) {
          try { await fs.rm(archive); } catch (failure) { cleanup = `; partial archive cleanup failed: ${sanitizedCause(failure, savedUrl)}`; }
        }
        throw new Error(`Restore stopped before any change: the current database could not be saved to ${archive} (${sanitizedCause(error, savedUrl)}${cleanup}). Nothing was restored.`);
      }
      try {
        await execute('pg_restore', ['--clean', '--if-exists', '--no-owner', '--no-acl', '--no-comments', '--single-transaction', '--dbname', env.PGDATABASE, receipt.file], { env });
      } catch (error) {
        throw new Error(`Restore stopped: pg_restore failed (${sanitizedCause(error, savedUrl)}). The database was not changed; its state before this restore is also saved at ${archive}.`);
      }
      try {
        await client.query('BEGIN');
        const objects = await postgresOwnedObjects(client, schemas);
        for (const object of objects) {
          if (!expected.has(`${object.kind} ${object.schema} ${object.name} ${object.owner}`)) {
            await client.query(`DROP ${object.kind} IF EXISTS ${object.target} CASCADE`);
          }
        }
        await client.query('COMMIT');
      } catch (error) {
        let rollback = '';
        try { await client.query('ROLLBACK'); } catch (failure) { rollback = `; rollback failed: ${sanitizedCause(failure, savedUrl)}`; }
        throw new Error(`Restore stopped after the backup was restored: objects created after the backup could not be removed (${sanitizedCause(error, savedUrl)}${rollback}). The state before this restore is saved at ${archive}; check the database before starting Speakeasy.`);
      }
      try {
        const actual = (await postgresOwnedObjects(client, schemas)).filter(object => object.kind === 'TABLE')
          .map(object => `${object.kind} ${object.schema} ${object.name} ${object.owner}`).sort();
        const tables = entries.filter(entry => entry.kind === 'TABLE').map(entry => entry.description).sort();
        if (JSON.stringify(actual) !== JSON.stringify(tables)) throw new Error('the restored table set differs');
        const ledgerExists = await client.query("SELECT to_regclass('public.kysely_migration') AS ledger");
        const ledger = ledgerExists.rows[0].ledger === null ? []
          : (await client.query(`SELECT name FROM ${quotePostgresIdentifier('public')}.${quotePostgresIdentifier('kysely_migration')} ORDER BY name`)).rows.map(row => row.name);
        if ((ledger.at(-1) ?? null) !== receipt.lastExecutedMigration || receipt.pendingMigrations.some(name => ledger.includes(name))) {
          throw new Error('the restored migration ledger differs');
        }
      } catch (error) {
        throw new Error(`Restore completed but the restored database does not match the backup ${receipt.file} (${sanitizedCause(error, savedUrl)}). The state before this restore is saved at ${archive}; check the database before starting Speakeasy.`);
      }
      return { database: source.database, host: source.host, port: source.port, archive,
        verification: 'pg_restore ok; objects match the snapshot; migration ledger matches the snapshot' };
    } finally { await client.end(); }
  } catch (error) {
    throw new Error(sanitizedCause(error, savedUrl), { cause: error });
  }
}

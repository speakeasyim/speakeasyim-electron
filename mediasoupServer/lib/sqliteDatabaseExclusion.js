import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const Database = createRequire(import.meta.url)('better-sqlite3');

export function sqliteOpenPath(filePath, platform = process.platform) {
  return platform === 'win32' ? path.win32.toNamespacedPath(path.win32.resolve(filePath)) : filePath;
}

export function acquireSqliteDatabaseExclusion(databasePath, { restore = false } = {}) {
  const filename = databasePath.trim();
  if (filename === '' || filename === ':memory:') {
    if (restore) throw Object.assign(new Error('Cannot restore an in-memory SQLite database'), { code: 'SQLITE_DATABASE_RESTORE_IN_MEMORY' });
    return { release() {} };
  }
  const absolute = path.resolve(filename);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const directory = fs.realpathSync(path.dirname(absolute));
  const target = fs.existsSync(absolute) ? fs.realpathSync(absolute) : path.join(directory, path.basename(absolute));
  const lockPath = `${target}.startup-restore-lock.sqlite`;
  if (fs.existsSync(lockPath)) {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Database exclusion requires a regular, singly linked lock file');
  }
  const lock = new Database(sqliteOpenPath(lockPath), { timeout: 0 });
  try {
    if (lock.pragma('journal_mode', { simple: true }) !== 'delete') throw new Error('Database exclusion requires rollback journal mode');
    lock.exec(restore ? 'BEGIN EXCLUSIVE' : 'BEGIN');
    if (!restore) lock.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch (error) {
    lock.close();
    if (error.code === 'SQLITE_BUSY') throw Object.assign(new Error('Database access refused: stop the server before restoring its database', { cause: error }), { code: 'SQLITE_DATABASE_RESTORE_EXCLUDED' });
    throw error;
  }
  return { release() { try { lock.exec('ROLLBACK'); } finally { lock.close(); } } };
}

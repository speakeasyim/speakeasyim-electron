import fs from 'node:fs';
import path from 'node:path';

export function windowsUpgradeRetentionPath(appRoot) {
  return path.join(path.dirname(appRoot), 'release-snapshot-retention.json');
}

export function readWindowsUpgradeSnapshotRetention(appRoot, filesystem = fs) {
  if (appRoot === undefined) return [];
  const file = windowsUpgradeRetentionPath(appRoot);
  let value;
  try { value = JSON.parse(filesystem.readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (value?.schema !== 1 || !Array.isArray(value.directories)
    || value.directories.some((directory) => typeof directory !== 'string' || !path.isAbsolute(directory))) {
    throw new Error(`Invalid unfinished upgrade snapshot retention: ${file}`);
  }
  return value.directories;
}

export function validateMigrationSnapshotReceipt(receipt) {
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Snapshot receipt must be an object');
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  const expectedVerification = { sqlite: 'integrity_check=ok', postgres: 'pg_restore --list ok' };
  const fields = {
    schemaVersion: receipt.schemaVersion === 1,
    dialect: ['sqlite', 'postgres'].includes(receipt.dialect),
    createdAt: nonempty(receipt.createdAt) && Number.isFinite(Date.parse(receipt.createdAt)),
    file: nonempty(receipt.file) && path.isAbsolute(receipt.file)
      && receipt.file.endsWith(receipt.dialect === 'sqlite' ? '.sqlite' : '.dump'),
    bytes: Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0,
    sha256: typeof receipt.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(receipt.sha256),
    lastExecutedMigration: receipt.lastExecutedMigration === null || nonempty(receipt.lastExecutedMigration),
    pendingMigrations: Array.isArray(receipt.pendingMigrations) && receipt.pendingMigrations.length > 0
      && receipt.pendingMigrations.every(nonempty),
    verification: nonempty(receipt.verification) && receipt.verification === expectedVerification[receipt.dialect],
    source: receipt.dialect === 'postgres'
      ? receipt.source !== null && typeof receipt.source === 'object' && Object.getPrototypeOf(receipt.source) === Object.prototype
        && Object.keys(receipt.source).sort().join(',') === 'database,host,port,user'
        && Object.values(receipt.source).every(nonempty)
      : receipt.source === undefined,
    restore: nonempty(receipt.restore)
  };
  const invalid = Object.entries(fields).filter(([, valid]) => !valid).map(([name]) => name);
  if (invalid.length > 0) throw new Error(`Invalid snapshot receipt fields: ${invalid.join(', ')}`);
  return receipt;
}

export function readMigrationSnapshotReceipt(receiptPath, filesystem = fs) {
  return validateMigrationSnapshotReceipt(JSON.parse(filesystem.readFileSync(receiptPath, 'utf8')));
}

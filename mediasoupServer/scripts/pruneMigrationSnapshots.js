import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readMigrationSnapshotReceipt, readWindowsUpgradeSnapshotRetention, windowsUpgradeRetentionPath } from '../lib/migrationSnapshotReceipt.js';
import { pruneMigrationSnapshots } from '../lib/migrationSnapshot.js';
import { isUnsupportedDirectoryFsync, writeJsonState } from '../lib/selfHosted/stateStore.js';

export async function releaseWindowsUpgradeSnapshots(appRoot) {
  if (!appRoot || !path.isAbsolute(appRoot)) throw new Error('An absolute app root is required');
  try {
    await fs.stat(path.join(path.dirname(appRoot), 'release-swap.json'));
    throw new Error('Unfinished upgrade still owns database backups');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const directories = readWindowsUpgradeSnapshotRetention(appRoot);
  const retention = windowsUpgradeRetentionPath(appRoot);
  let remaining = [...directories];
  let complete = true;
  for (const directory of directories) {
    let cleaned = true;
    const receipts = [];
    for (const name of await fs.readdir(directory)) {
      if (!name.endsWith('.sqlite.json')) continue;
      const file = path.join(directory, name);
      try {
        const receipt = readMigrationSnapshotReceipt(file);
        if (`${receipt.file}.json` !== file) throw new Error('Snapshot receipt must name its own backup');
        try { await fs.lstat(receipt.file); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await fs.unlink(file);
          continue;
        }
        receipts.push(receipt);
      }
      catch (error) { cleaned = false; console.warn(`Database backup receipt retained: ${file} (${error.message})`); }
    }
    receipts.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.file.localeCompare(left.file));
    if (receipts.length > 0) {
      const outcome = await pruneMigrationSnapshots(receipts[0], []);
      if (outcome.status !== 'complete') cleaned = false;
    }
    if (cleaned) {
      const handle = await fs.open(directory, 'r');
      try { await handle.sync(); } catch (error) { if (!isUnsupportedDirectoryFsync(error, process.platform)) throw error; }
      finally { await handle.close(); }
      remaining = remaining.filter((entry) => entry !== directory);
      writeJsonState(retention, { schema: 1, directories: remaining });
    } else {
      complete = false;
    }
  }
  if (remaining.length === 0) {
    try { await fs.unlink(retention); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return complete;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [appRoot, ...extra] = process.argv.slice(2);
  try {
    if (extra.length) throw new Error('Usage: node scripts/pruneMigrationSnapshots.js <app-root>');
    if (!(await releaseWindowsUpgradeSnapshots(appRoot))) process.exitCode = 1;
  } catch (error) {
    console.error(`Database backup cleanup incomplete: ${error.message}`);
    process.exitCode = 1;
  }
}

const [receiptPath, destination, ...extra] = process.argv.slice(2);
for (const key of Object.keys(process.env)) if (/^PG/u.test(key)) delete process.env[key];
try {
  if (!receiptPath || !destination || extra.length) throw new Error('Usage: node scripts/restoreMigrationSnapshot.js <snapshot-receipt.json> <database.sqlite or saved server environment file>; stop the server first');
  const { readMigrationSnapshotReceipt } = await import('../lib/migrationSnapshotReceipt.js');
  const { restoreSqliteMigrationSnapshot, restorePostgresMigrationSnapshot } = await import('../lib/migrationSnapshot.js');
  const restore = readMigrationSnapshotReceipt(receiptPath).dialect === 'postgres' ? restorePostgresMigrationSnapshot : restoreSqliteMigrationSnapshot;
  console.info(JSON.stringify(await restore(receiptPath, destination)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

import { sql } from 'kysely';

async function readColumnNames(db, table) {
  const { rows } = await sql`SELECT name FROM pragma_table_info(${table})`.execute(db);
  return rows.map((row) => row.name);
}

async function readForeignKeysEnabled(db) {
  const { rows } = await sql.raw('PRAGMA foreign_keys').execute(db);
  return Number(rows[0]?.foreign_keys) === 1;
}

export async function rebuildSqliteTablesWithForeignKeysOff(db, migrationName, rebuild) {
  if (!(await readForeignKeysEnabled(db))) {
    throw new Error(`${migrationName} requires SQLite foreign_keys=ON before its table rebuild`);
  }
  await sql.raw('PRAGMA foreign_keys = OFF').execute(db);
  let rebuildError = null;
  try {
    if (await readForeignKeysEnabled(db)) {
      throw new Error(`${migrationName} could not disable SQLite foreign_keys; a transaction is already open`);
    }
    await db.transaction().execute(async (trx) => {
      await rebuild(trx);
      const violations = await sql.raw('PRAGMA foreign_key_check').execute(trx);
      if (violations.rows.length > 0) {
        throw new Error(
          `${migrationName} produced ${violations.rows.length} SQLite foreign-key violation(s)`,
          { cause: { violations: violations.rows } }
        );
      }
    });
  } catch (error) {
    rebuildError = error;
  }
  let restorationError = null;
  try {
    await sql.raw('PRAGMA foreign_keys = ON').execute(db);
  } catch (error) {
    restorationError = error;
  }
  if (rebuildError && restorationError) {
    throw new AggregateError([rebuildError, restorationError], `${migrationName} SQLite table rebuild failed`);
  }
  if (rebuildError) {
    throw rebuildError;
  }
  if (restorationError) {
    throw restorationError;
  }
}

export async function copySqliteRowsByColumnName(db, sourceTable, targetTable) {
  const sourceColumns = await readColumnNames(db, sourceTable);
  const targetColumns = await readColumnNames(db, targetTable);
  const missing = targetColumns.filter((column) => !sourceColumns.includes(column));
  const unexpected = sourceColumns.filter((column) => !targetColumns.includes(column));
  if (targetColumns.length === 0 || missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `Cannot copy ${sourceTable} into ${targetTable}: column sets differ ` +
      `(missing from source: ${missing.join(', ') || 'none'}; absent from target: ${unexpected.join(', ') || 'none'})`
    );
  }
  const columnList = sql.join(targetColumns.map((column) => sql.id(column)));
  await sql`INSERT INTO ${sql.table(targetTable)} (${columnList}) SELECT ${columnList} FROM ${sql.table(sourceTable)}`.execute(db);
}

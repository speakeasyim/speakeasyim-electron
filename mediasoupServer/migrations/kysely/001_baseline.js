import fs from 'node:fs';
import crypto from 'node:crypto';
import { sql } from 'kysely';
import { isPostgres, isSqlite } from '../../lib/kyselyDb.js';

export const BASELINE_ID = 'speakeasy-initial-baseline';

export const BASELINE_STATEMENTS = Object.freeze({
  postgres: Object.freeze({ file: '../baseline/postgres.statements.json', sha256: 'a67ff62df3164fad809a5927b8ca52b090a254c9107b98c7674f931904ab30ac' }),
  sqlite: Object.freeze({ file: '../baseline/sqlite.statements.json', sha256: 'cbe2800c61f760b13c7e30887de35b4f6a6410c971fccce0b604c5d9005b8f85' })
});

export async function up(db) {
  const dialect = isPostgres() ? 'postgres' : isSqlite() ? 'sqlite' : null;
  if (dialect === null) throw new Error('The baseline schema requires PostgreSQL or SQLite');
  const bytes = fs.readFileSync(new URL(BASELINE_STATEMENTS[dialect].file, import.meta.url));
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== BASELINE_STATEMENTS[dialect].sha256) {
    throw Object.assign(new Error(`The ${dialect} baseline statements do not match 001_baseline.js; this server package is incomplete or was changed`), { code: 'BASELINE_STATEMENTS_CHANGED' });
  }
  for (const statement of JSON.parse(bytes).statements) await sql.raw(statement).execute(db);
}

export async function down() {
  throw new Error('The baseline schema cannot be reverted');
}

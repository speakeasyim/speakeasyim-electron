import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Client } from 'pg';
import { getPostgresConnectionOptions } from './kyselyDb.js';
import { sqliteOpenPath } from './sqliteDatabaseExclusion.js';

const lockKey = "hashtextextended('speakeasy:serving-runtime:v1', 0)";
const require = createRequire(import.meta.url);

function guardError(code, cause) {
  return Object.assign(new Error(code, cause ? { cause } : undefined), { code });
}

function fileIdentity(filePath) {
  const stat = fs.lstatSync(filePath, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) {
    throw new Error('Serving runtime requires a regular, singly linked database file');
  }
  return { device: stat.dev, inode: stat.ino };
}

function assertFileIdentity(filePath, expected) {
  const actual = fileIdentity(filePath);
  if (actual.device !== expected.device || actual.inode !== expected.inode) {
    throw new Error('Serving runtime database file identity changed');
  }
}

export async function acquireServingRuntimeGuard({ dialect, databaseUrl, sqlitePath, onLockLost }) {
  if (typeof onLockLost !== 'function') throw new TypeError('onLockLost is required');
  if (!['postgres', 'sqlite'].includes(dialect)) throw new TypeError('Unsupported serving database dialect');
  let connection;
  let loss = null;
  let acquired = false;
  let releasing = false;
  let released = false;
  let releasePromise = null;
  let assertPhysicalOwnership = () => {};
  const lose = cause => {
    if (releasing || released || loss) return;
    loss = guardError('SERVING_RUNTIME_OWNERSHIP_LOST', cause);
    if (acquired) onLockLost(loss);
  };
  const assertCurrent = () => {
    if (loss) throw loss;
    if (!acquired || releasing || released) throw guardError('SERVING_RUNTIME_OWNERSHIP_LOST');
    try {
      assertPhysicalOwnership();
    } catch (error) {
      lose(error);
      throw loss;
    }
  };

  try {
    if (dialect === 'postgres') {
      if (typeof databaseUrl !== 'string' || !databaseUrl) throw new TypeError('databaseUrl is required');
      connection = new Client(getPostgresConnectionOptions(databaseUrl));
      connection.on('error', lose);
      connection.on('end', () => lose(new Error('Serving runtime PostgreSQL session ended')));
      await connection.connect();
      const result = await connection.query(`SELECT pg_try_advisory_lock(${lockKey}) AS acquired`);
      if (result.rows[0]?.acquired !== true) throw guardError('SERVING_RUNTIME_ALREADY_OWNED');
      if (loss) throw loss;
    } else {
      if (typeof sqlitePath !== 'string' || !sqlitePath || sqlitePath === ':memory:' || sqlitePath.startsWith('file:')) {
        throw new TypeError('Serving runtime requires a filesystem SQLite database');
      }
      const applicationPath = fs.realpathSync(sqlitePath);
      const applicationIdentity = fileIdentity(applicationPath);
      const sidecarPath = `${applicationPath}.serving-runtime-lock.sqlite`;
      if (fs.existsSync(sidecarPath)) fileIdentity(sidecarPath);
      const Database = require('better-sqlite3');
      connection = new Database(sqliteOpenPath(sidecarPath), { timeout: 0 });
      connection.pragma('busy_timeout = 0');
      const mode = connection.pragma('journal_mode = DELETE', { simple: true });
      if (mode !== 'delete') throw new Error('Serving runtime lock requires SQLite rollback journal mode');
      connection.exec('BEGIN EXCLUSIVE');
      const sidecarIdentity = fileIdentity(sidecarPath);
      assertPhysicalOwnership = () => {
        if (!connection.open || !connection.inTransaction) throw new Error('Serving runtime SQLite transaction ended');
        assertFileIdentity(applicationPath, applicationIdentity);
        assertFileIdentity(sidecarPath, sidecarIdentity);
      };
      assertPhysicalOwnership();
    }
    acquired = true;
  } catch (error) {
    releasing = true;
    let failure = error;
    if (dialect === 'sqlite' && error.code === 'SQLITE_BUSY') failure = guardError('SERVING_RUNTIME_ALREADY_OWNED', error);
    try {
      if (connection) {
        if (dialect === 'postgres') await connection.end();
        else if (connection.open) connection.close();
      }
    } catch (cleanupError) {
      throw new AggregateError([failure, cleanupError], 'Serving runtime acquisition and cleanup failed', { cause: failure });
    }
    throw failure;
  }

  const runtimeId = crypto.randomUUID();
  const release = () => {
    if (releasePromise) return releasePromise;
    releasePromise = (async () => {
      const errors = [];
      try { assertCurrent(); } catch (error) { errors.push(error); }
      releasing = true;
      if (dialect === 'postgres') {
        if (!loss) {
          try {
            const result = await connection.query(`SELECT pg_advisory_unlock(${lockKey}) AS released`);
            if (result.rows[0]?.released !== true) throw new Error('Serving runtime advisory unlock did not release ownership');
          } catch (error) { errors.push(error); }
        }
        try { await connection.end(); } catch (error) { errors.push(error); }
      } else {
        try { connection.exec('ROLLBACK'); } catch (error) { errors.push(error); }
        try { connection.close(); } catch (error) { errors.push(error); }
      }
      released = true;
      if (errors.length) throw new AggregateError(errors, 'Serving runtime guard release failed');
    })();
    return releasePromise;
  };
  return Object.freeze({ runtimeId, assertCurrent, release });
}

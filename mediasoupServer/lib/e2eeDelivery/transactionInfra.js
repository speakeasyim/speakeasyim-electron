import {
  db,
  isPostgres,
  isSqlite,
  isSqliteTransactionOpen
} from '../kyselyDb.js';
import { sql } from 'kysely';

const activeAuthorityTransactions = new WeakSet();
const authorityCommitCallbacks = new WeakMap();
const authorityCommitFinalizers = new WeakMap();

export function afterAuthorityCommit(trx, callback) {
  assertAuthorityWriteTransaction(trx);
  authorityCommitCallbacks.get(trx).add(callback);
}

export function beforeAuthorityCommit(trx, key, finalizer) {
  assertAuthorityWriteTransaction(trx);
  const finalizers = authorityCommitFinalizers.get(trx);
  if (finalizers.has(key)) throw new Error(`Authority commit finalizer ${key} is already registered`);
  finalizers.set(key, finalizer);
}

async function runAuthorityCommitFinalizers(trx, finalizers) {
  const ran = new Set();
  let pending = [...finalizers.keys()];
  while (pending.length > 0) {
    for (const key of pending) {
      ran.add(key);
      await finalizers.get(key)(trx);
    }
    pending = [...finalizers.keys()].filter(key => !ran.has(key));
  }
}

async function runAuthorityCommitCallbacks(callbacks) {
  const publications = [];
  for (const callback of callbacks) {
    try {
      publications.push(Promise.resolve(callback()));
    } catch (error) {
      publications.push(Promise.reject(error));
    }
  }
  const results = await Promise.allSettled(publications);
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (failures.length > 0) {
    const error = new AggregateError(failures, 'Authority mutation committed but publication failed');
    error.code = 'AUTHORITY_COMMIT_PUBLICATION_FAILED';
    error.committed = true;
    throw error;
  }
}

function assertDeliveryPersistenceReady() {
  if (!isPostgres() && !isSqlite()) {
    throw new Error('E2EE delivery persistence requires DB_TYPE=postgres or DB_TYPE=sqlite.');
  }
}

function lockForUpdate(query) {
  return isPostgres() ? query.forUpdate() : query;
}

function lockForUpdateSkipLocked(query) {
  return isPostgres() ? query.forUpdate().skipLocked() : query;
}

function createCodedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}


function isPostgresLockTimeoutError(error) {
  let current = error;
  while (current) {
    if (String(current?.code || '').trim() === '55P03') {
      return true;
    }
    current = current.cause;
  }
  return false;
}


const TEMPORARY_AUTHORITY_WRITE_CODES = new Set([
  'E2EE_ROW_LOCK_TIMEOUT', '40001', '40P01', '53300', '57P01', '57P02', '57P03',
  '08000', '08001', '08003', '08004', '08006',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  'SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_BUSY_TIMEOUT', 'SQLITE_LOCKED', 'SQLITE_LOCKED_SHAREDCACHE'
]);
const TEMPORARY_POSTGRES_POOL_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
  'Connection terminated unexpectedly',
  'Query read timeout'
]);

function isTemporaryAuthorityWriteFailure(error) {
  return TEMPORARY_AUTHORITY_WRITE_CODES.has(error?.code) || TEMPORARY_POSTGRES_POOL_MESSAGES.has(error?.message);
}

async function runSqliteImmediateTransaction(work) {
  return await db().connection().execute(async (connection) => {
    await sql`BEGIN IMMEDIATE`.execute(connection);
    try {
      const result = await work(connection);
      await sql`COMMIT`.execute(connection);
      return result;
    } catch (error) {
      if (isSqliteTransactionOpen()) {
        try {
          await sql`ROLLBACK`.execute(connection);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'SQLite E2EE write transaction rollback failed', { cause: error });
        }
      }
      throw error;
    }
  });
}

export function assertAuthorityWriteTransaction(trx) {
  if (!activeAuthorityTransactions.has(trx)) {
    throw new Error('An active authority write transaction is required');
  }
}

async function runAuthorityWriteTransaction(work) {
  assertDeliveryPersistenceReady();
  let callbacks;
  const execute = async (trx) => {
    activeAuthorityTransactions.add(trx);
    callbacks = new Set();
    const finalizers = new Map();
    authorityCommitCallbacks.set(trx, callbacks);
    authorityCommitFinalizers.set(trx, finalizers);
    try {
      const result = await work(trx);
      await runAuthorityCommitFinalizers(trx, finalizers);
      return result;
    } finally {
      activeAuthorityTransactions.delete(trx);
      authorityCommitCallbacks.delete(trx);
      authorityCommitFinalizers.delete(trx);
    }
  };
  let result;
  if (isSqlite()) {
    result = await runSqliteImmediateTransaction(execute);
  } else {
    try {
      result = await db().transaction().setIsolationLevel('read committed').execute(async (trx) => {
        await sql`SET LOCAL lock_timeout = '5000ms'`.execute(trx);
        await sql`SELECT pg_advisory_xact_lock(hashtextextended('speakeasy:room-authority-write:v1', 0))`.execute(trx);
        return await execute(trx);
      });
    } catch (error) {
      if (isPostgresLockTimeoutError(error)) {
        const timeout = createCodedError(
          'E2EE_ROW_LOCK_TIMEOUT',
          'E2EE transaction timed out waiting for an authority lock'
        );
        timeout.cause = error;
        throw timeout;
      }
      throw error;
    }
  }
  await runAuthorityCommitCallbacks(callbacks);
  return result;
}

export {
  assertDeliveryPersistenceReady,
  createCodedError,
  isTemporaryAuthorityWriteFailure,
  lockForUpdate,
  lockForUpdateSkipLocked,
  runAuthorityWriteTransaction
};

function mutationRowCount(result) {
  return Number(result?.numUpdatedRows ?? 0);
}

function assertSingleMutationRow(result, code, message) {
  if (mutationRowCount(result) !== 1) {
    throw createCodedError(code, message);
  }
}

function nowTimingMs() {
  return Number(process.hrtime.bigint()) / 1000000;
}

function toJsonColumn(value) {
  return isSqlite() ? JSON.stringify(value) : value;
}

export {
  mutationRowCount,
  assertSingleMutationRow,
  nowTimingMs,
  toJsonColumn
};

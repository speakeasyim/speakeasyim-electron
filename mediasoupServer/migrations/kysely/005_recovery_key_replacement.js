import crypto from 'crypto';
import { sql } from 'kysely';
import { isPostgres, isSqlite, normalizeSqliteWriteRecord } from '../../lib/kyselyDb.js';
import { rebuildSqliteTablesWithForeignKeysOff, copySqliteRowsByColumnName } from './_sqliteTableRebuild.js';

const MIGRATION = '005_recovery_key_replacement';
const TABLE = 'e2ee_recovery_key_replacements';

function replacementTableStatement() {
  const postgres = isPostgres();
  const uuid = postgres ? 'uuid' : 'TEXT';
  const text = postgres ? 'text' : 'TEXT';
  const timestamp = postgres ? 'timestamp with time zone' : 'TEXT';
  const now = postgres ? 'now()' : "(strftime('%Y-%m-%d %H:%M:%f','now'))";
  return `CREATE TABLE "e2ee_recovery_key_replacements" (
    "replacement_id" ${uuid} NOT NULL,
    "user_id" ${text} NOT NULL,
    "server_profile_id" ${text} NOT NULL,
    "registration_session_id" ${uuid},
    "setup_device_id" ${uuid} NOT NULL,
    "record_id" ${uuid},
    "staged_escrow_blob_id" ${uuid},
    "state" ${text} NOT NULL,
    "abandon_reason" ${text},
    "created_at" ${timestamp} NOT NULL DEFAULT ${now},
    "updated_at" ${timestamp} NOT NULL DEFAULT ${now},
    "settled_at" ${timestamp},
    CONSTRAINT "e2ee_recovery_key_replacements_pkey" PRIMARY KEY ("replacement_id"),
    CONSTRAINT "e2ee_recovery_key_replacements_state_check" CHECK (state IN ('started', 'registered', 'completed', 'abandoned')),
    CONSTRAINT "e2ee_recovery_key_replacements_abandon_reason_check" CHECK (abandon_reason IN ('superseded', 'restored-from-current-key')),
    CONSTRAINT "e2ee_recovery_key_replacements_abandoned_reason_check" CHECK ((state = 'abandoned') = (abandon_reason IS NOT NULL)),
    CONSTRAINT "e2ee_recovery_key_replacements_settled_check" CHECK ((state IN ('completed', 'abandoned')) = (settled_at IS NOT NULL)),
    CONSTRAINT "e2ee_recovery_key_replacements_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT "e2ee_recovery_key_replacements_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "e2ee_recovery_opaque_records" ("record_id") ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT "e2ee_recovery_key_replacements_staged_escrow_blob_id_fkey" FOREIGN KEY ("staged_escrow_blob_id") REFERENCES "e2ee_root_escrow_blobs" ("id") ON DELETE SET NULL ON UPDATE NO ACTION
  )`;
}

const REPLACEMENT_INDEXES = [
  `CREATE UNIQUE INDEX "idx_e2ee_recovery_key_replacements_session" ON "e2ee_recovery_key_replacements" ("registration_session_id") WHERE registration_session_id IS NOT NULL`,
  `CREATE UNIQUE INDEX "idx_e2ee_recovery_key_replacements_record" ON "e2ee_recovery_key_replacements" ("record_id") WHERE record_id IS NOT NULL`,
  `CREATE UNIQUE INDEX "idx_e2ee_recovery_key_replacements_open" ON "e2ee_recovery_key_replacements" ("user_id", "server_profile_id") WHERE state IN ('started', 'registered')`
];

const ESCROW_GENERATION_INDEX = 'CREATE INDEX "idx_e2ee_root_escrow_blobs_user_generation" ON "e2ee_root_escrow_blobs" ("user_id", "root_generation")';

const SQLITE_ESCROW_TABLE = `CREATE TABLE "e2ee_root_escrow_blobs_rebuild" ("id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "root_generation" INTEGER NOT NULL, "kdf_profile" TEXT NOT NULL, "envelope_json" TEXT NOT NULL, "enrollment_json" TEXT NOT NULL, "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')), "rotated_out_at" TEXT, PRIMARY KEY ("id"), CHECK (length(enrollment_json) > 0), CHECK (length(envelope_json) > 0), CHECK (length(kdf_profile) > 0), CHECK (root_generation >= 1), FOREIGN KEY ("user_id") REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE NO ACTION)`;

function historyRestoreStateColumnStatement() {
  return `ALTER TABLE "e2ee_recovery_recovered_devices" ADD COLUMN "history_restore_state" ${isPostgres() ? 'text' : 'TEXT'} NOT NULL DEFAULT 'settled' CONSTRAINT "e2ee_recovery_recovered_devices_history_restore_state_check" CHECK (history_restore_state IN ('owed', 'settled'))`;
}

async function dropEscrowGenerationUniqueness(db) {
  if (isPostgres()) {
    await sql.raw('ALTER TABLE "e2ee_root_escrow_blobs" DROP CONSTRAINT "e2ee_root_escrow_blobs_user_generation_unique"').execute(db);
  } else {
    await sql.raw(SQLITE_ESCROW_TABLE).execute(db);
    await copySqliteRowsByColumnName(db, 'e2ee_root_escrow_blobs', 'e2ee_root_escrow_blobs_rebuild');
    await sql.raw('DROP TABLE "e2ee_root_escrow_blobs"').execute(db);
    await sql.raw('ALTER TABLE "e2ee_root_escrow_blobs_rebuild" RENAME TO "e2ee_root_escrow_blobs"').execute(db);
  }
  await sql.raw(ESCROW_GENERATION_INDEX).execute(db);
}

function timestampMillis(value) {
  if (value instanceof Date) return value.getTime();
  const millis = Date.parse(`${String(value).replace(' ', 'T')}Z`);
  if (!Number.isFinite(millis)) throw new Error(`${MIGRATION}: unreadable timestamp ${String(value)}`);
  return millis;
}

function write(row) {
  return normalizeSqliteWriteRecord(row, isSqlite());
}

export async function backfillRecoveryKeyReplacements(db) {
  const sessions = await db.selectFrom('e2ee_recovery_opaque_registration_sessions as session')
    .innerJoin('user', 'user.id', 'session.user_id')
    .select(['session.registration_session_id', 'session.user_id', 'session.server_profile_id', 'session.setup_device_id', 'session.created_at']).execute();
  const records = await db.selectFrom('e2ee_recovery_opaque_records as record')
    .innerJoin('user', 'user.id', 'record.user_id')
    .leftJoin('e2ee_recovery_registration_receipts as receipt', 'receipt.record_id', 'record.record_id')
    .select(['record.record_id', 'record.user_id', 'record.server_profile_id', 'record.setup_device_id', 'record.created_at', 'receipt.registration_session_id'])
    .where('record.state', '=', 'active')
    .where(eb => eb.not(eb.exists(eb.selectFrom('e2ee_recovery_backups as backup').select('backup.backup_id').whereRef('backup.record_id', '=', 'record.record_id'))))
    .execute();
  const candidates = new Map();
  const add = (candidate) => {
    const key = JSON.stringify([candidate.userId, candidate.serverProfileId]);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(candidate);
  };
  for (const session of sessions) {
    add({ state: 'started', userId: String(session.user_id), serverProfileId: String(session.server_profile_id),
      registrationSessionId: String(session.registration_session_id), recordId: null,
      setupDeviceId: String(session.setup_device_id), createdAt: session.created_at });
  }
  const registeredRecordIds = new Set();
  for (const record of records) {
    if (registeredRecordIds.has(String(record.record_id))) continue;
    registeredRecordIds.add(String(record.record_id));
    add({ state: 'registered', userId: String(record.user_id), serverProfileId: String(record.server_profile_id),
      registrationSessionId: record.registration_session_id === null ? null : String(record.registration_session_id),
      recordId: String(record.record_id), setupDeviceId: String(record.setup_device_id), createdAt: record.created_at });
  }
  const settledAt = new Date();
  const summary = { open: 0, superseded: 0, rotatedRecords: 0 };
  for (const group of candidates.values()) {
    group.sort((left, right) => timestampMillis(left.createdAt) - timestampMillis(right.createdAt)
      || (left.state === right.state ? 0 : left.state === 'registered' ? -1 : 1));
    const newest = group.length - 1;
    for (const [index, candidate] of group.entries()) {
      const open = index === newest;
      await db.insertInto(TABLE).values(write({
        replacement_id: crypto.randomUUID(),
        user_id: candidate.userId,
        server_profile_id: candidate.serverProfileId,
        registration_session_id: candidate.registrationSessionId,
        setup_device_id: candidate.setupDeviceId,
        record_id: candidate.recordId,
        staged_escrow_blob_id: null,
        state: open ? candidate.state : 'abandoned',
        abandon_reason: open ? null : 'superseded',
        created_at: candidate.createdAt,
        updated_at: settledAt,
        settled_at: open ? null : settledAt
      })).execute();
      if (open) summary.open += 1;
      else summary.superseded += 1;
      if (!open && candidate.recordId !== null) {
        await db.updateTable('e2ee_recovery_opaque_records').set(write({ state: 'rotated', updated_at: settledAt }))
          .where('record_id', '=', candidate.recordId).execute();
        summary.rotatedRecords += 1;
      }
    }
  }
  return summary;
}

async function apply(db) {
  await sql.raw(replacementTableStatement()).execute(db);
  for (const statement of REPLACEMENT_INDEXES) await sql.raw(statement).execute(db);
  await dropEscrowGenerationUniqueness(db);
  await sql.raw(historyRestoreStateColumnStatement()).execute(db);
  console.info(MIGRATION, await backfillRecoveryKeyReplacements(db));
}

export async function up(db) {
  if (!isPostgres() && !isSqlite()) throw new Error(`${MIGRATION}: unsupported dialect`);
  if (isSqlite()) await rebuildSqliteTablesWithForeignKeysOff(db, MIGRATION, apply);
  else if (db.isTransaction) await apply(db);
  else await db.transaction().execute(apply);
}

export async function down() {
  throw new Error(`${MIGRATION} is forward-only`);
}

import { sql } from 'kysely';
import { isPostgres } from '../../lib/kyselyDb.js';
import { rebuildSqliteTablesWithForeignKeysOff, copySqliteRowsByColumnName } from './_sqliteTableRebuild.js';

async function widenPostgresKindChecks(db) {
  await sql`ALTER TABLE e2ee_room_authority_transitions DROP CONSTRAINT e2ee_room_authority_transitions_intent_kind_check`.execute(db);
  await sql`ALTER TABLE e2ee_room_authority_transitions DROP CONSTRAINT e2ee_room_authority_transitions_execution_kind_check`.execute(db);
  await sql`ALTER TABLE e2ee_room_authority_transitions ADD CONSTRAINT e2ee_room_authority_transitions_intent_kind_check CHECK (intent_kind IN ('room_enrollment','room_pending_add','room_member_remove','room_device_remove','room_self_remove','room_drain_remove','room_identity_replace_join','room_identity_replace_remove','room_external_join_publish','room_protocol_control','room_self_update'))`.execute(db);
  await sql`ALTER TABLE e2ee_room_authority_transitions ADD CONSTRAINT e2ee_room_authority_transitions_execution_kind_check CHECK (execution_kind IN ('room_bootstrap','room_external_join','room_enrollment_satisfied','room_pending_add','room_member_remove','room_device_remove','room_device_remove_satisfied','room_self_remove','room_drain_remove','room_identity_replace_join','room_identity_replace_remove','room_external_join_publish','room_protocol_control','room_drain_remove_satisfied','room_self_update'))`.execute(db);
}

async function rebuildSqliteTransitions(trx) {
  await sql`CREATE TABLE "e2ee_room_authority_transitions_repaired" ("transition_id" TEXT NOT NULL, "operation_id" TEXT NOT NULL, "server_profile_id" TEXT NOT NULL, "room_id" TEXT NOT NULL, "room_incarnation_id" TEXT NOT NULL, "intent_kind" TEXT NOT NULL, "execution_kind" TEXT, "ticket" bigint NOT NULL, "transition_revision" bigint NOT NULL DEFAULT (0), "server_authority_revision" bigint NOT NULL, "state" TEXT NOT NULL, "initiator_user_id" TEXT NOT NULL, "initiator_device_id" TEXT NOT NULL, "initiator_connection_id" TEXT NOT NULL, "executor_user_id" TEXT, "executor_device_id" TEXT, "executor_connection_id" TEXT, "created_at" TEXT NOT NULL, "expires_at" TEXT, "terminal_at" TEXT, "target" TEXT NOT NULL, "baseline" TEXT, "preparation" TEXT, "prepared_target" TEXT, "request_fingerprint" TEXT NOT NULL, "prepare_fingerprint" TEXT, "commit_fingerprint" TEXT, "terminal_reason" TEXT, "terminal_stage" TEXT, "accepted_receipt" TEXT, "accepted_recipients" TEXT, "blocked_reason" TEXT, PRIMARY KEY ("transition_id"), UNIQUE ("operation_id"), UNIQUE ("server_profile_id", "room_id", "ticket"), CONSTRAINT "e2ee_room_authority_transitions_deadline_check" CHECK ((execution_kind IS NULL AND expires_at IS NULL) OR (execution_kind IS NOT NULL AND expires_at IS NOT NULL)), CHECK ((state IN ('queued','held','prepared','sealed') AND terminal_at IS NULL AND terminal_reason IS NULL AND terminal_stage IS NULL) OR (state='committed' AND terminal_at IS NOT NULL AND accepted_receipt IS NOT NULL) OR (state IN ('rejected','cancelled','expired') AND terminal_at IS NOT NULL AND terminal_reason IS NOT NULL AND terminal_stage IS NOT NULL)), CHECK (blocked_reason IN ('held_turn', 'leaf_removal_pending', 'sequence_reservation_open')), CHECK (execution_kind IN ('room_bootstrap','room_external_join','room_enrollment_satisfied','room_pending_add','room_member_remove','room_device_remove','room_device_remove_satisfied','room_self_remove','room_drain_remove','room_identity_replace_join','room_identity_replace_remove','room_external_join_publish','room_protocol_control','room_drain_remove_satisfied','room_self_update')), CHECK (intent_kind IN ('room_enrollment','room_pending_add','room_member_remove','room_device_remove','room_self_remove','room_drain_remove','room_identity_replace_join','room_identity_replace_remove','room_external_join_publish','room_protocol_control','room_self_update')), CHECK (server_authority_revision >= 0), CHECK (state IN ('queued','held','prepared','sealed','committed','rejected','cancelled','expired')), CHECK (state NOT IN ('held','prepared','sealed','committed') OR (execution_kind IS NOT NULL AND executor_user_id IS NOT NULL AND executor_device_id IS NOT NULL AND executor_connection_id IS NOT NULL AND baseline IS NOT NULL)), CHECK (state NOT IN ('prepared','sealed') OR preparation IS NOT NULL), CHECK (state NOT IN ('sealed','committed') OR prepared_target IS NOT NULL), CHECK (state!='queued' OR (execution_kind IS NULL AND baseline IS NULL AND preparation IS NULL AND prepared_target IS NULL AND executor_device_id IS NULL)), CHECK (state='committed' OR accepted_receipt IS NULL), CHECK (ticket >= 0), CHECK (transition_revision >= 0), FOREIGN KEY ("server_profile_id", "room_id") REFERENCES "e2ee_room_authority_scopes" ("server_profile_id", "room_id") ON DELETE RESTRICT ON UPDATE NO ACTION)`.execute(trx);
  await copySqliteRowsByColumnName(trx, 'e2ee_room_authority_transitions', 'e2ee_room_authority_transitions_repaired');
  await sql`DROP TABLE "e2ee_room_authority_transitions"`.execute(trx);
  await sql`ALTER TABLE "e2ee_room_authority_transitions_repaired" RENAME TO "e2ee_room_authority_transitions"`.execute(trx);
  await sql`CREATE UNIQUE INDEX "idx_room_authority_held" ON "e2ee_room_authority_transitions" ("server_profile_id", "room_id") WHERE state IN ('held','prepared','sealed')`.execute(trx);
  await sql`CREATE INDEX "idx_room_authority_executor_connection_id" ON "e2ee_room_authority_transitions" ("executor_connection_id") WHERE state IN ('queued','held','prepared','sealed')`.execute(trx);
  await sql`CREATE INDEX "idx_room_authority_expires_at" ON "e2ee_room_authority_transitions" ("expires_at") WHERE state IN ('queued','held','prepared','sealed')`.execute(trx);
  await sql`CREATE INDEX "idx_room_authority_initiator_connection_id" ON "e2ee_room_authority_transitions" ("initiator_connection_id") WHERE state IN ('queued','held','prepared','sealed')`.execute(trx);
}

export async function up(db) {
  if (isPostgres()) {
    await widenPostgresKindChecks(db);
    return;
  }
  await rebuildSqliteTablesWithForeignKeysOff(db, '003_room_self_update_intent', rebuildSqliteTransitions);
}

export async function down() {
  throw new Error('The room self update intent migration cannot be reverted');
}

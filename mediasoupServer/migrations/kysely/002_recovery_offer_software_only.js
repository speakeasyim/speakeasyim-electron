import { isPostgres, isSqlite } from '../../lib/kyselyDb.js';

const MIGRATION = '002_recovery_offer_software_only';
const UNSUPPORTED_MODES = ['hardware_enclave', 'external_helper'];

function refuseRetiredDefaults(table, { count }) {
  if (Number(count) > 0) {
    throw new Error(`${MIGRATION}: ${table} has ${Number(count)} row(s) whose default recovery mode is hardware enclave or external helper. Set the default recovery mode to software-only before upgrading.`);
  }
}

async function apply(db) {
  refuseRetiredDefaults('e2ee_recovery_policy_defaults', await db.selectFrom('e2ee_recovery_policy_defaults')
    .select((eb) => eb.fn.countAll().as('count')).where('default_mode', 'in', UNSUPPORTED_MODES).executeTakeFirstOrThrow());
  refuseRetiredDefaults('e2ee_recovery_user_policies', await db.selectFrom('e2ee_recovery_user_policies')
    .select((eb) => eb.fn.countAll().as('count')).where('default_mode', 'in', UNSUPPORTED_MODES).executeTakeFirstOrThrow());
  refuseRetiredDefaults('e2ee_recovery_role_policies', await db.selectFrom('e2ee_recovery_role_policies')
    .select((eb) => eb.fn.countAll().as('count')).where('default_mode', 'in', UNSUPPORTED_MODES).executeTakeFirstOrThrow());
  await db.updateTable('e2ee_recovery_allowed_modes').set({ is_enabled: isPostgres() ? false : 0 })
    .where('mode', 'in', UNSUPPORTED_MODES).execute();
}

export async function up(db) {
  if (!isPostgres() && !isSqlite()) throw new Error(`${MIGRATION}: unsupported dialect`);
  if (db.isTransaction) await apply(db);
  else await db.transaction().execute(apply);
}

export async function down() {
  throw new Error(`${MIGRATION} is forward-only`);
}

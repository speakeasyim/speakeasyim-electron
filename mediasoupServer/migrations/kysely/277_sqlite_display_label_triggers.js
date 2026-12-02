import { isSqlite, sql } from '../../lib/kyselyDb.js';

const syncTriggers = [
  ['user_insert', 'INSERT ON "user"', 'NEW.id'],
  ['user_update', 'UPDATE OF name ON "user"', 'NEW.id'],
  ['profile_insert', 'INSERT ON user_profiles', 'NEW.user_id'],
  ['profile_update', 'UPDATE OF display_name ON user_profiles', 'NEW.user_id'],
  ['profile_delete', 'DELETE ON user_profiles', 'OLD.user_id']
];

async function replaceSyncTriggers(db) {
  for (const [event, clause, userId] of syncTriggers) {
    const name = `user_display_label_${event}_sync`;
    await sql.raw(`DROP TRIGGER IF EXISTS ${name}`).execute(db);
    await sql.raw(`
      CREATE TRIGGER ${name} AFTER ${clause} FOR EACH ROW BEGIN
        DELETE FROM user_display_labels WHERE user_id = ${userId};
        INSERT INTO user_display_labels (user_id, normalized_label)
          SELECT id, lower(trim(name)) FROM "user" WHERE id = ${userId}
          UNION
          SELECT user_id, lower(trim(display_name)) FROM user_profiles
          WHERE user_id = ${userId} AND display_name IS NOT NULL;
      END
    `).execute(db);
  }
}

export async function up(db) {
  if (!isSqlite()) return;
  if (db.isTransaction) await replaceSyncTriggers(db);
  else await db.transaction().execute(replaceSyncTriggers);
}

export async function down() {
  throw new Error('The SQLite display label trigger migration is forward-only');
}

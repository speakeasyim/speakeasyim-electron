import { randomUUID } from 'node:crypto';

const permissionName = 'chat.customEmoji.manage';

async function grantCustomEmojiManagement(db) {
  await db.insertInto('permissions')
    .values({ id: randomUUID(), name: permissionName })
    .onConflict(conflict => conflict.column('name').doNothing())
    .execute();

  await db.insertInto('role_permissions')
    .columns(['role_id', 'permission_id'])
    .expression(db.selectFrom('roles')
      .crossJoin('permissions')
      .select(['roles.id', 'permissions.id'])
      .where('roles.name', '=', 'Admin')
      .where('permissions.name', '=', permissionName))
    .onConflict(conflict => conflict.columns(['role_id', 'permission_id']).doNothing())
    .execute();
}

export async function up(db) {
  if (db.isTransaction) await grantCustomEmojiManagement(db);
  else await db.transaction().execute(grantCustomEmojiManagement);
}

export async function down() {
  throw new Error('275_custom_emoji_permission is forward-only');
}

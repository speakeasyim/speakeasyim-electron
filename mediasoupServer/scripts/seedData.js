import { clearFeatureCache, writeAppFeaturesWithinTransaction } from '../lib/appFeatures.js';
import { clearRuntimeConfigCache } from '../lib/runtimeConfig.js';
import { parseScreenShareMaxBitrateBps } from '../lib/socketHandlers/media/screenShareBitrateCapPolicy.js';
import { ROOM_CHAT_SETTINGS_NEW_ROOM_VALUES } from '../lib/roomChatSettingsPolicy.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { verifyPassword } from 'better-auth/crypto';
import {
  initializeDatabase,
  getDb,
  isSqlite,
  normalizeSqliteWriteRecord
} from '../lib/kyselyDb.js';
import { ensureEnvironmentLoaded } from '../lib/envBootstrap.js';
import { runAuthorityWriteTransaction } from '../lib/e2eeDelivery/transactionInfra.js';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import { auth, setupAuth } from '../auth.js';
import { createUserProfile, getUserProfile, updatePasswordChangeRequirement, updateUserStatusIfMatches } from '../lib/userProfilesDb.js';
import { assignRole } from '../lib/usersDb.js';
import { normalizeDisplayLabelKey } from '../lib/displayLabelInvariant.js';
import { GLOBAL_ADMIN_REQUIRED_PERMISSIONS } from '../lib/globalAdminInvariant.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveAdminCredentialsPath(env = process.env) {
  return env.ADMIN_CREDENTIALS_FILE || path.resolve(path.dirname(__filename), '..', 'data', 'first-admin.txt');
}

ensureEnvironmentLoaded({ path: path.resolve(__dirname, '../.env'), quiet: true });

const DEFAULT_CANONICAL_ROOM_MAX_FILE_SIZE = 5242880;
const CANONICAL_ROOMS = Object.freeze([
  Object.freeze({ name: 'General Voice', room_type: 'voice' }),
  Object.freeze({ name: 'Meeting Room', room_type: 'voice' }),
  Object.freeze({ name: 'General Text', room_type: 'text' }),
  Object.freeze({ name: 'Feedback', room_type: 'text' }),
  Object.freeze({ name: 'Bug Reports', room_type: 'text' }),
  Object.freeze({ name: 'Example Forum', room_type: 'forum' })
]);
// Helper function to validate email format
function isValidEmail(email) {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

// Interactive prompt for admin email if not set in environment
async function promptForAdminEmail() {
  const readlineModule = await import('node:readline');
  const readline = readlineModule.default || readlineModule;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    const askEmail = () => {
      rl.question('📧 Please enter the admin email address: ', (email) => {
        const trimmedEmail = email.trim();
        
        if (!trimmedEmail) {
          console.log('❌ Email address cannot be empty. Please try again.');
          askEmail();
          return;
        }
        
        if (!isValidEmail(trimmedEmail)) {
          console.log('❌ Invalid email format. Please enter a valid email address.');
          askEmail();
          return;
        }
        
        rl.close();
        resolve(trimmedEmail);
      });
    };
    
    console.log('\n🚀 ADMIN_USER environment variable is not set in .env file');
    console.log('ℹ️  An admin user is required to manage the system');
    askEmail();
  });
}

async function logAudit(action, targetType, targetId, data = {}) {
  try {
    const id = uuidv4();
    const db = getDb();
    
    await db
      .insertInto('audit_logs')
      .values({
        id,
        actor_id: null,
        actor_kind: 'none',
        action,
        target_type: targetType,
        target_id: targetId,
        data: JSON.stringify(data)
      })
      .execute();
  } catch (err) {
    console.warn('Failed to log audit:', err.message);
  }
}

function envTrue(val) {
  return String(val).toLowerCase() === 'true';
}

function randomString(len = 32) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

function readRequiredSecretFile(filePath, label) {
  const resolvedPath = path.resolve(filePath);
  let contents;
  try {
    contents = fs.readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    throw new Error(`${label} is configured but cannot be read: ${resolvedPath}: ${error.message}`);
  }

  const secret = contents.trim();
  if (!secret) {
    throw new Error(`${label} is configured but empty: ${resolvedPath}`);
  }

  return secret;
}

function resolveSeedAdminPassword(env = process.env) {
  const adminPass = String(env.ADMIN_PASS || '').trim();
  if (adminPass) {
    return {
      password: adminPass,
      generated: false,
      source: 'ADMIN_PASS'
    };
  }

  const adminBootstrapPasswordFile = String(env.ADMIN_BOOTSTRAP_PASSWORD_FILE || '').trim();
  if (adminBootstrapPasswordFile) {
    return {
      password: readRequiredSecretFile(adminBootstrapPasswordFile, 'ADMIN_BOOTSTRAP_PASSWORD_FILE'),
      generated: false,
      source: 'ADMIN_BOOTSTRAP_PASSWORD_FILE'
    };
  }

  return {
    password: randomString(32),
    generated: true,
    source: 'generated'
  };
}

function resolveRoomEncryptionMode(roomType) {
  if (roomType === 'forum') {
    return 'plaintext_forum';
  }
  if (roomType === 'text') {
    return 'mls_v2';
  }
  if (roomType === 'voice') {
    return 'media_mls_v1';
  }
  throw new Error(`Unsupported room_type for seed encryption mode: ${roomType}`);
}

async function seedCanonicalRooms(db, createdById) {
  if (!createdById) {
    console.warn('⚠️  Skipping canonical room seed (no admin user available for created_by)');
    return [];
  }

  const ensuredRooms = [];
  const createdRooms = [];
  for (const roomDef of CANONICAL_ROOMS) {
    const values = {
      name: roomDef.name,
      room_type: roomDef.room_type,
      encryption_mode: resolveRoomEncryptionMode(roomDef.room_type),
      status: 'ENABLED',
      max_participants: 100,
      max_file_size: DEFAULT_CANONICAL_ROOM_MAX_FILE_SIZE,
      is_private: false,
      created_by: createdById
    };

    const existingRoom = await db
      .selectFrom('rooms')
      .select(['id', 'name', 'room_type'])
      .where('name', '=', roomDef.name)
      .where('room_type', '=', roomDef.room_type)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .executeTakeFirst();

    if (existingRoom) {
      await db
        .updateTable('rooms')
        .set({
          encryption_mode: values.encryption_mode,
          status: values.status,
          max_participants: values.max_participants,
          max_file_size: values.max_file_size,
          is_private: values.is_private,
          created_by: values.created_by
        })
        .where('id', '=', existingRoom.id)
        .execute();
      ensuredRooms.push(existingRoom);
      continue;
    }

    const now = new Date();
    values.id = uuidv4();
    values.created_at = now;
    values.updated_at = now;

    const room = await db
      .insertInto('rooms')
      .values({ ...values, ...ROOM_CHAT_SETTINGS_NEW_ROOM_VALUES })
      .returning(['id', 'name', 'room_type'])
      .executeTakeFirstOrThrow();
    ensuredRooms.push(room);
    createdRooms.push(room);
  }

  await logAudit('bootstrap.rooms.created', 'system', null, {
    rooms: ensuredRooms.map((room) => `${room.name} (${room.room_type})`),
    createdCount: createdRooms.length
  });
  if (createdRooms.length > 0) {
    console.info(`✅ Canonical rooms created: ${createdRooms.map((room) => room.name).join(', ')}`);
    const createdVoiceRooms = createdRooms.filter((room) => room.room_type === 'voice');
    if (createdVoiceRooms.length > 0) {
      console.info(`✅ Canonical voice rooms created: ${createdVoiceRooms.map((room) => room.name).join(', ')}`);
    }
  } else {
    console.info('✅ Canonical rooms already match the expected set');
  }
  return ensuredRooms;
}

async function seedRolesAndPermissions() {
  const sqliteMode = isSqlite();
  if (!process.env.DATABASE_URL && !sqliteMode) return;

  const PERMISSIONS = [
    // Room permissions
    'room.create',
    'room.update',
    'room.delete',
    'room.invite',
    'room.kick',
    'room.moderate',
    'room.join',        // Join rooms and create peers
    'room.produce',     // Produce media (audio/video)
    'room.view',        // View room lists and peer information
    
    // Chat message permissions
    'chat.message.send',        // Send messages in channels
    'chat.message.edit_own',    // Edit own messages
    'chat.message.delete_own',  // Delete own messages
    'chat.message.delete_any',  // Delete any message for everyone
    'chat.message.moderate',    // Hide/unhide any message

    'chat.customEmoji.manage',
    'file.moderate',

    // E2EE recovery permissions
    'e2ee.recovery.admin',
    'e2ee.recovery.grant',
    
    // System permissions
    'invite.manage',
    'role.assign',
    'system.manage_settings',
    'system.view_admin_panel',
    'telemetry.manage',
    'user.approve',
    'user.update',
    'user.delete'
  ];

  const ROLES = ['Admin', 'Moderator', 'Member', 'Guest'];
  const rolePermissionsByName = {
    Admin: PERMISSIONS,
    Moderator: [
      'room.moderate', 'room.update', 'room.join', 'room.produce', 'room.view',
      'room.invite', 'room.kick', 'chat.message.send',
      'chat.message.edit_own', 'chat.message.delete_own', 'chat.message.delete_any',
      'chat.message.moderate',
      'invite.manage'
    ],
    Member: [
      'room.join', 'room.produce', 'room.view',
      'chat.message.send', 'chat.message.edit_own', 'chat.message.delete_own'
    ],
    Guest: [
      'room.view',
      'chat.message.send'
    ]
  };

  const seeded = await runAuthorityWriteTransaction(async (trx) => {
    const createdPermissions = await trx
      .insertInto('permissions')
      .values(PERMISSIONS.map((perm) => (
        { id: uuidv4(), name: perm }
      )))
      .onConflict((oc) => oc.column('name').doNothing())
      .returning('name')
      .execute();

    const createdRoles = await trx
      .insertInto('roles')
      .values(ROLES.map((role) => (
        { id: uuidv4(), name: role }
      )))
      .onConflict((oc) => oc.column('name').doNothing())
      .returning('name')
      .execute();

    const createdPermissionNames = new Set(createdPermissions.map((perm) => perm.name));
    const createdRoleNames = new Set(createdRoles.map((role) => role.name));
    const roleRows = await trx
      .selectFrom('roles')
      .select(['id', 'name'])
      .where('name', 'in', ROLES)
      .execute();
    const permRows = await trx
      .selectFrom('permissions')
      .select(['id', 'name'])
      .where('name', 'in', PERMISSIONS)
      .execute();
    const permissionIdsByName = new Map(permRows.map((perm) => [perm.name, perm.id]));
    const rolePermissionValues = [];
    for (const role of roleRows) {
      for (const permissionName of rolePermissionsByName[role.name]) {
        if (createdRoleNames.has(role.name) || createdPermissionNames.has(permissionName)) {
          rolePermissionValues.push({
            role_id: role.id,
            permission_id: permissionIdsByName.get(permissionName)
          });
        }
      }
    }

    if (rolePermissionValues.length > 0) {
      await trx
        .insertInto('role_permissions')
        .values(rolePermissionValues)
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    return {
      createdPermissions: [...createdPermissionNames].sort(),
      createdRoles: [...createdRoleNames].sort()
    };
  });

  await logAudit('bootstrap.permissions.seeded', 'system', null, { count: PERMISSIONS.length, createdPermissions: seeded.createdPermissions });
  await logAudit('bootstrap.roles.seeded', 'system', null, { roles: ROLES, createdRoles: seeded.createdRoles });
}

const ADOPTABLE_BOOTSTRAP_PROFILE_STATUSES = new Set(['ACTIVE', 'PENDING_EMAIL_VERIFICATION', 'PENDING_MANUAL_APPROVAL']);

function normalizeBootstrapAdminEmail(value) {
  return String(value).trim().toLowerCase();
}

function createSeedBootstrapError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function bootstrapFailureCode(error) {
  if (typeof error?.body?.code === 'string') {
    return error.body.code;
  }
  if (typeof error?.code === 'string') {
    return error.code;
  }
  return 'SEED_BOOTSTRAP_ADMIN_FAILED';
}

export async function listActiveGlobalAdminAuthorityUserIds(db) {
  const grants = await db
    .selectFrom('user_role_scopes as scope')
    .innerJoin('role_permissions as role_permission', 'role_permission.role_id', 'scope.role_id')
    .innerJoin('permissions as permission', 'permission.id', 'role_permission.permission_id')
    .innerJoin('user_profiles as profile', 'profile.user_id', 'scope.user_id')
    .innerJoin('user as account', 'account.id', 'scope.user_id')
    .select(['scope.user_id as userId', 'permission.name as permissionName'])
    .where('scope.room_id', 'is', null)
    .where('profile.status', '=', 'ACTIVE')
    .where('permission.name', 'in', GLOBAL_ADMIN_REQUIRED_PERMISSIONS)
    .orderBy('account.createdAt', 'asc')
    .orderBy('account.id', 'asc')
    .execute();
  const permissionsByUserId = new Map();
  for (const grant of grants) {
    const userId = String(grant.userId);
    if (!permissionsByUserId.has(userId)) {
      permissionsByUserId.set(userId, new Set());
    }
    permissionsByUserId.get(userId).add(grant.permissionName);
  }
  return [...permissionsByUserId]
    .filter(([, permissions]) => GLOBAL_ADMIN_REQUIRED_PERMISSIONS.every((permission) => permissions.has(permission)))
    .map(([userId]) => userId);
}

async function chooseBootstrapAdminAccountName(db) {
  for (let ordinal = 1; ; ordinal += 1) {
    const name = ordinal === 1 ? 'Admin' : `Admin ${ordinal}`;
    const holder = await db
      .selectFrom('user_display_labels')
      .select('user_id')
      .where('normalized_label', '=', normalizeDisplayLabelKey(name))
      .executeTakeFirst();
    if (!holder) {
      return name;
    }
  }
}

async function ensureBootstrapAdminProfile(userId) {
  const profile = await getUserProfile(userId);
  if (profile) {
    return profile;
  }
  return createUserProfile(userId, null, 'ACTIVE');
}

async function activateBootstrapAdmin(db, userId, adminRoleId) {
  await db
    .updateTable('user')
    .set(normalizeSqliteWriteRecord({ emailVerified: true }))
    .where('id', '=', userId)
    .execute();
  const profile = await ensureBootstrapAdminProfile(userId);
  if (profile.status !== 'ACTIVE') {
    const transition = await updateUserStatusIfMatches(userId, profile.status, 'ACTIVE');
    if (!transition.updated) {
      throw createSeedBootstrapError('SEED_BOOTSTRAP_STATUS_CHANGED', 'Bootstrap admin profile status changed during activation');
    }
  }
  await assignRole({ userId, roleId: adminRoleId, roomId: null });
}

async function adoptExistingBootstrapAdmin(db, userId, adminRoleId) {
  const profile = await getUserProfile(userId);
  if (profile && !ADOPTABLE_BOOTSTRAP_PROFILE_STATUSES.has(profile.status)) {
    const code = profile.status === 'PENDING_DELETION' ? 'ACCOUNT_DELETION_PENDING' : 'SEED_BOOTSTRAP_TARGET_SUSPENDED';
    console.error(`❌ Admin bootstrap refused (${code}): the ADMIN_USER account is ${profile.status} and cannot become the administrator. Set ADMIN_USER to a different account and restart the server.`);
    await logAudit('bootstrap.admin.refused', 'user', userId, { code });
    return;
  }
  await activateBootstrapAdmin(db, userId, adminRoleId);
  console.info('✅ Existing ADMIN_USER account granted the Admin role');
  await logAudit('bootstrap.admin.adopted_existing', 'user', userId, { role: 'Admin', scope: 'global' });
}

function writeDurableBootstrapFile(target, contents) {
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, contents);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, target);
  syncBootstrapDirectory(directory);
}

function syncBootstrapDirectory(directory) {
  if (process.platform === 'win32') return;
  const descriptor = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

async function createBootstrapAdmin(db, adminEmail, adminRoleId, pending, pendingPath) {
  console.info('🚀 Bootstrapping admin user...');
  const adminPassword = pending ? { password: pending.password, generated: true, source: 'generated' } : resolveSeedAdminPassword();
  const adminPass = adminPassword.password;
  const accountName = pending ? pending.accountName : await chooseBootstrapAdminAccountName(db);
  const outPath = resolveAdminCredentialsPath();
  if (adminPassword.generated && !pending) {
    writeDurableBootstrapFile(pendingPath, JSON.stringify({ email: adminEmail, accountName, password: adminPass }));
  }
  let user = await db.selectFrom('user').select('id').where('email', '=', adminEmail).executeTakeFirst();
  if (user) {
    const credential = await db.selectFrom('account').select('password').where('userId', '=', user.id).where('providerId', '=', 'credential').executeTakeFirst();
    if (!pending || !credential?.password || !await verifyPassword({ hash: credential.password, password: adminPass })) {
      throw createSeedBootstrapError('SEED_BOOTSTRAP_PENDING_MISMATCH', 'Pending bootstrap credentials do not belong to this account');
    }
    const profile = await getUserProfile(user.id);
    if (profile && !ADOPTABLE_BOOTSTRAP_PROFILE_STATUSES.has(profile.status)) {
      throw createSeedBootstrapError('SEED_BOOTSTRAP_PENDING_STATUS', 'Pending bootstrap account cannot be activated');
    }
  } else {
    await auth.api.signUpEmail({ body: { email: adminEmail, password: adminPass, name: accountName } });
    console.info('✅ Admin user created');
    await logAudit('bootstrap.admin.created', 'user', adminEmail, {
      passwordGenerated: adminPassword.generated,
      passwordSource: adminPassword.source
    });
    user = await db.selectFrom('user').select('id').where('email', '=', adminEmail).executeTakeFirst();
  }
  if (!user) {
    throw createSeedBootstrapError('SEED_BOOTSTRAP_ADMIN_MISSING', 'Bootstrap admin account is missing after sign-up');
  }
  const userId = user.id;
  await ensureBootstrapAdminProfile(userId);
  await updatePasswordChangeRequirement(userId, adminPassword.generated);
  if (adminPassword.generated) {
    writeDurableBootstrapFile(outPath, `email: ${adminEmail}\npassword: ${adminPass}\n\nIMPORTANT: The desktop client cannot connect until you change this password in a web browser.\n1. Open https://<your server domain>/auth/login?redirect=/change-password in a web browser (add :<port> after the domain if your HTTPS port is not 443).\n2. Sign in with the email and password above.\n3. On the Change Your Password page, enter the password above as Current Password, enter a new password of at least 8 characters twice and click Change Password.\n4. Sign in from the desktop client with this email and your new password.\n`);
    fs.unlinkSync(pendingPath);
    syncBootstrapDirectory(path.dirname(pendingPath));
    console.info('🔐 Password change will be required on first login');
  }
  await activateBootstrapAdmin(db, userId, adminRoleId);
  console.info('✅ Admin role assigned to bootstrap user');
  await logAudit('bootstrap.admin.role_assigned', 'user', userId, { role: 'Admin', scope: 'global' });
}

async function bootstrapGlobalAdmin(db, adminRoleId) {
  try {
    let adminEmail = normalizeBootstrapAdminEmail(process.env.ADMIN_USER ?? '');
    if (!adminEmail) {
      adminEmail = normalizeBootstrapAdminEmail(await promptForAdminEmail());
      console.log('✅ Admin email configured');
    }
    const pendingPath = `${resolveAdminCredentialsPath()}.pending`;
    const pendingRecord = fs.existsSync(pendingPath) ? JSON.parse(fs.readFileSync(pendingPath, 'utf8')) : null;
    if (pendingRecord && (typeof pendingRecord.email !== 'string' || typeof pendingRecord.password !== 'string' || typeof pendingRecord.accountName !== 'string')) {
      throw createSeedBootstrapError('SEED_BOOTSTRAP_PENDING_INVALID', 'Pending bootstrap record is malformed');
    }
    const pendingAccount = pendingRecord
      ? await db.selectFrom('user').select('id').where('email', '=', pendingRecord.email).executeTakeFirst()
      : undefined;
    if (pendingRecord && !pendingAccount) {
      fs.unlinkSync(pendingPath);
      syncBootstrapDirectory(path.dirname(pendingPath));
    }
    const pending = pendingAccount ? pendingRecord : null;
    if (pending && pending.email !== adminEmail) {
      throw createSeedBootstrapError('SEED_BOOTSTRAP_PENDING_MISMATCH', 'Pending bootstrap belongs to a different account');
    }
    const existingUser = await db
      .selectFrom('user')
      .select('id')
      .where('email', '=', adminEmail)
      .executeTakeFirst();
    if (existingUser && !pending) {
      await adoptExistingBootstrapAdmin(db, existingUser.id, adminRoleId);
    } else {
      await createBootstrapAdmin(db, adminEmail, adminRoleId, pending, pendingPath);
    }
  } catch (error) {
    const code = bootstrapFailureCode(error);
    console.error(`❌ Admin bootstrap failed (${code}); the server continues without an administrator and retries at the next start`);
    await logAudit('bootstrap.admin.failed', 'system', null, { code });
  }
}

async function seedRoomsAndAdmin() {
  if (envTrue(process.env.SKIP_SEED_DATA)) {
    console.info('⏭️  SKIP_SEED_DATA=true – skipping initial data seeding');
    return;
  }

  if (!process.env.DATABASE_URL && !isSqlite()) {
    console.warn('⚠️  DATABASE_URL not set and not using SQLite – cannot seed data');
    return;
  }

  const cloudBitrate = process.env.SELFHOST_SETUP_MODE === 'cloud'
    ? parseScreenShareMaxBitrateBps(process.env.SCREEN_SHARE_MAX_BITRATE_BPS)
    : undefined;
  await initializeDatabase();
  const db = getDb();

  await seedRolesAndPermissions();

  if (cloudBitrate !== undefined) {
    const inserted = await db.transaction().execute(async trx => {
      const row = await trx.insertInto('runtime_configs').values({
        key: 'media.screenShare.maxBitrateBps', value_json: JSON.stringify(cloudBitrate),
        value_type: 'number', mutability_class: 'hot-reload', state: 'active'
      }).onConflict(conflict => conflict.column('key').doNothing()).returning('key').executeTakeFirst();
      if (row) await writeAppFeaturesWithinTransaction(trx, { 'features.screenShareBitrateCap': true });
      return row;
    });
    if (inserted) {
      clearFeatureCache();
      clearRuntimeConfigCache();
    }
  }

  const adminRole = await db
    .selectFrom('roles')
    .select('id')
    .where('name', '=', 'Admin')
    .executeTakeFirst();

  if (!adminRole) {
    console.error('❌ Admin role not found in database. This should not happen after role seeding.');
    return;
  }

  const existingAdminUsers = await listActiveGlobalAdminAuthorityUserIds(db);

  if (existingAdminUsers.length > 0) {
    console.info(`✅ ${existingAdminUsers.length} admin user(s) already exist in the system`);
    console.info('⏭️  Skipping admin user creation');
  } else {
    await bootstrapGlobalAdmin(db, adminRole.id);
  }

  const roomCountResult = await db
    .selectFrom('rooms')
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst();

  const roomCount = Number(roomCountResult?.count || 0);

  if (roomCount === 0) {
    const [createdById = null] = await listActiveGlobalAdminAuthorityUserIds(db);
    console.info('🚀 Seeding initial rooms...');
    await seedCanonicalRooms(db, createdById);
  } else {
    console.info(`ℹ️  Rooms table already has ${roomCount} entries – skipping canonical room seeding`);
  }

  console.info('ℹ️  Canonical room seed does not create room-linked chat channels');
  console.info('✅ Seed data process completed');
}

export { seedRoomsAndAdmin };
export { seedRolesAndPermissions };
export { resolveSeedAdminPassword };
export {
  CANONICAL_ROOMS,
  seedCanonicalRooms,
};

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
}

if (isMainModule()) {
  (async () => {
    try {
      await initializeDatabase();
      await setupAuth();  // Initialize auth when running standalone
      await seedRolesAndPermissions();
      await seedRoomsAndAdmin();
      console.info('Seeding completed');
      process.exit(0);
    } catch (err) {
      console.error('Seeding failed:', err);
      process.exit(1);
    }
  })();
}

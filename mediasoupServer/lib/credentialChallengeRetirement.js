import { encodeAuthDate } from './serverDateTime.js';
import { generateRandomString, symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { db, isPostgres } from './kyselyDb.js';

const RESET_PASSWORD_IDENTIFIER_PREFIX = 'reset-password:';
const PENDING_TWO_FACTOR_IDENTIFIER_PREFIX = '2fa-';
export const PASSWORD_RESET_LINK_TTL_SECONDS = 3600;

export async function repairConfirmedEnrollment(queryDb, { userId }) {
  await queryDb.updateTable('twoFactor').set({ verified: true })
    .where('userId', '=', userId)
    .where('verified', '=', false)
    .where((eb) => eb.exists(eb.selectFrom('user').select('id')
      .where('id', '=', userId).where('twoFactorEnabled', '=', true)))
    .execute();
}

function deleteUserChallenges(queryDb, userId, prefixes) {
  return queryDb.deleteFrom('verification')
    .where('value', '=', userId)
    .where((eb) => eb.or(prefixes.map((prefix) => eb('identifier', 'like', `${prefix}%`))))
    .execute();
}

export async function fenceCredentialChange(queryDb, { userId, keepSessionToken, retireResetLinks }) {
  await queryDb.transaction().execute(async (trx) => {
    let sessions = trx.deleteFrom('session').where('userId', '=', userId);
    if (keepSessionToken !== null) sessions = sessions.where('token', '!=', keepSessionToken);
    await sessions.execute();
    const prefixes = retireResetLinks
      ? [RESET_PASSWORD_IDENTIFIER_PREFIX, PENDING_TWO_FACTOR_IDENTIFIER_PREFIX]
      : [PENDING_TWO_FACTOR_IDENTIFIER_PREFIX];
    await deleteUserChallenges(trx, userId, prefixes);
  });
}

export async function retirePasswordResetLinks(queryDb, { userId }) {
  await deleteUserChallenges(queryDb, userId, [RESET_PASSWORD_IDENTIFIER_PREFIX]);
}

export async function issueAdminPasswordResetLink(trx, { userId, now }) {
  await retirePasswordResetLinks(trx, { userId });
  const token = generateRandomString(24, 'a-z', 'A-Z', '0-9');
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET_LINK_TTL_SECONDS * 1000);
  await trx.insertInto('verification').values({
    id: crypto.randomUUID(),
    identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}${token}`,
    value: userId,
    expiresAt: encodeAuthDate(expiresAt),
    createdAt: encodeAuthDate(now),
    updatedAt: encodeAuthDate(now)
  }).execute();
  return { token, expiresAt };
}

export async function admitPasswordResetLink({ userId, email, token }) {
  const identifier = `${RESET_PASSWORD_IDENTIFIER_PREFIX}${token}`;
  return db().transaction().execute(async (trx) => {
    let userQuery = trx.selectFrom('user').select('email').where('id', '=', userId);
    if (isPostgres()) userQuery = userQuery.forUpdate();
    const current = await userQuery.executeTakeFirst();
    if (!current || current.email !== email) {
      await trx.deleteFrom('verification').where('identifier', '=', identifier).execute();
      return 'address-changed';
    }
    const own = await trx.selectFrom('verification').select('id').where('identifier', '=', identifier).executeTakeFirst();
    return own ? 'admitted' : 'superseded';
  });
}

export async function retireOlderPasswordResetLinks(queryDb, { userId, token }) {
  const identifier = `${RESET_PASSWORD_IDENTIFIER_PREFIX}${token}`;
  await queryDb.deleteFrom('verification')
    .where('value', '=', userId)
    .where('identifier', 'like', `${RESET_PASSWORD_IDENTIFIER_PREFIX}%`)
    .where('createdAt', '<', (eb) => eb.selectFrom('verification').select('createdAt').where('identifier', '=', identifier))
    .execute();
}

export async function retireUndeliveredChallenge(queryDb, { id }) {
  await queryDb.deleteFrom('verification').where('id', '=', id).execute();
}

const BACKUP_CODE_SETTLE_AFTER_MS = 60000;
const BACKUP_CODE_RESTORE_TTL_MS = 30 * 24 * 3600 * 1000;

export async function readBackupCodes(queryDb, { userId, secretConfig }) {
  const row = await queryDb.selectFrom('twoFactor').select(['id', 'backupCodes']).where('userId', '=', userId).executeTakeFirst();
  if (!row) return null;
  return { id: row.id, ciphertext: row.backupCodes, codes: JSON.parse(await symmetricDecrypt({ key: secretConfig, data: row.backupCodes })) };
}

export async function recordBackupCodeAttempt(queryDb, { userId, attemptId, code, secretConfig, now }) {
  const identifier = `backup-code-restore:${userId}:${attemptId}`;
  await queryDb.insertInto('verification').values({
    id: crypto.randomUUID(), identifier, value: await symmetricEncrypt({ key: secretConfig, data: code }),
    expiresAt: encodeAuthDate(new Date(now.getTime() + BACKUP_CODE_RESTORE_TTL_MS)),
    createdAt: encodeAuthDate(now), updatedAt: encodeAuthDate(now)
  }).execute();
  const current = await readBackupCodes(queryDb, { userId, secretConfig });
  if (!current?.codes.includes(code)) {
    await queryDb.deleteFrom('verification').where('identifier', '=', identifier).execute();
    return false;
  }
  return true;
}

export async function settleBackupCodeAttempt(queryDb, { userId, attemptId }) {
  await queryDb.deleteFrom('verification').where('identifier', '=', `backup-code-restore:${userId}:${attemptId}`).execute();
}

export async function settleLeftoverBackupCodeAttempts(queryDb, { userId, secretConfig, now }) {
  return queryDb.transaction().execute(async (trx) => {
    let factorQuery = trx.selectFrom('twoFactor').select(['id', 'backupCodes']).where('userId', '=', userId);
    if (isPostgres()) factorQuery = factorQuery.forUpdate();
    const factor = await factorQuery.executeTakeFirst();
    const records = await trx.selectFrom('verification').selectAll().where('identifier', 'like', `backup-code-restore:${userId}:%`).execute();
    if (!factor) {
      await trx.deleteFrom('verification').where('identifier', 'like', `backup-code-restore:${userId}:%`).execute();
      return [];
    }
    let ciphertext = factor.backupCodes;
    let codes = JSON.parse(await symmetricDecrypt({ key: secretConfig, data: ciphertext }));
    const unsettled = [];
    for (const record of records) {
      const code = await symmetricDecrypt({ key: secretConfig, data: record.value });
      if (now.getTime() - new Date(record.createdAt).getTime() < BACKUP_CODE_SETTLE_AFTER_MS) {
        unsettled.push(code);
        continue;
      }
      const session = await trx.selectFrom('session').select('id').where('userId', '=', userId).where('createdAt', '>=', record.createdAt).executeTakeFirst();
      if (codes.includes(code) || session) {
        await trx.deleteFrom('verification').where('id', '=', record.id).execute();
        continue;
      }
      const restoredCodes = [...codes, code];
      const restoredCiphertext = await symmetricEncrypt({ key: secretConfig, data: JSON.stringify(restoredCodes) });
      const updated = await trx.updateTable('twoFactor').set({ backupCodes: restoredCiphertext })
        .where('id', '=', factor.id).where('backupCodes', '=', ciphertext).executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 1) {
        await trx.deleteFrom('verification').where('id', '=', record.id).execute();
        codes = restoredCodes;
        ciphertext = restoredCiphertext;
      } else unsettled.push(code);
    }
    return unsettled;
  });
}

export async function readTrustDeviceRow(queryDb, { identifier }) {
  return await queryDb.selectFrom('verification').selectAll().where('identifier', '=', identifier).executeTakeFirst() ?? null;
}

export async function settleRotatedTrustDevice(queryDb, { snapshot, successorIdentifier }) {
  await queryDb.transaction().execute(async (trx) => {
    if (!await readTrustDeviceRow(trx, { identifier: snapshot.identifier })) {
      const predecessor = await readTrustDeviceRow(trx, { identifier: `trust-device-predecessor-${snapshot.identifier}` });
      if (predecessor) {
        await trx.deleteFrom('verification').where('identifier', '=', predecessor.value).execute();
        const links = await trx.selectFrom('verification').selectAll().where('identifier', 'like', 'trust-device-predecessor-%')
          .where('value', '=', predecessor.value).execute();
        for (const link of links) {
          await trx.deleteFrom('verification').where('id', '=', link.id).execute();
          await trx.deleteFrom('verification').where('identifier', '=', link.identifier.slice('trust-device-predecessor-'.length)).execute();
        }
      }
      await trx.insertInto('verification').values({
        id: snapshot.id, identifier: snapshot.identifier, value: snapshot.value,
        expiresAt: snapshot.expiresAt, createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt
      }).execute();
    }
    await trx.insertInto('verification').values({
      id: crypto.randomUUID(), identifier: `trust-device-predecessor-${successorIdentifier}`, value: snapshot.identifier,
      expiresAt: snapshot.expiresAt, createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt
    }).execute();
  });
}

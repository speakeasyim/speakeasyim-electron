import crypto from 'crypto';
import { verifyPassword } from 'better-auth/crypto';
import { db } from './kyselyDb.js';
import { normalizeDate } from './serverDateTime.js';
import {
  assertDevicePersistenceReady,
  createCodedError,
  lockForUpdate,
  requireServerProfileIdMatchesInTransaction,
  requireString
} from './e2eeDeviceCredentialDb.js';

const ACCOUNT_REAUTH_TOKEN_TTL_MS = 5 * 60 * 1000;
const REPLACE_E2EE_IDENTITY_PURPOSE = 'replace-e2ee-identity';

function hashOpaqueToken(token) {
  return crypto.createHash('sha256').update(requireString(token, 'accountReauthToken')).digest('base64url');
}

async function requireCredentialPasswordHashInTransaction(trx, userId) {
  const account = await trx
    .selectFrom('account')
    .select(['password'])
    .where('userId', '=', userId)
    .where('providerId', '=', 'credential')
    .where('password', 'is not', null)
    .executeTakeFirst();
  const passwordHash = account?.password;
  if (typeof passwordHash !== 'string' || passwordHash.trim() === '') {
    throw new Error('Password reauth is unavailable for this account. E2EE identity replacement requires a password account.');
  }
  return passwordHash;
}

export async function consumeAccountReauthTokenInTransaction(trx, {
  userId,
  serverProfileId,
  purpose,
  accountReauthToken
}) {
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedPurpose = requireString(purpose, 'purpose');
  const tokenHash = hashOpaqueToken(accountReauthToken);
  const token = await lockForUpdate(trx
    .selectFrom('e2ee_account_reauth_tokens')
    .selectAll()
    .where('token_hash', '=', tokenHash))
    .executeTakeFirst();
  if (!token) {
    throw createCodedError(
      'E2EE_REAUTH_TOKEN_INVALID',
      'fresh password reauth is required before replacing E2EE identity'
    );
  }
  if (
    String(token.user_id) !== normalizedUserId ||
    String(token.server_profile_id) !== normalizedServerProfileId ||
    String(token.purpose) !== normalizedPurpose
  ) {
    throw createCodedError(
      'E2EE_REAUTH_TOKEN_INVALID',
      'password reauth token does not match this replacement request'
    );
  }
  if (token.consumed_at !== null) {
    throw createCodedError('E2EE_REAUTH_TOKEN_USED', 'password reauth token was already used');
  }
  if (normalizeDate(token.expires_at, 'accountReauthToken.expiresAt').getTime() <= Date.now()) {
    throw createCodedError('E2EE_REAUTH_TOKEN_EXPIRED', 'password reauth token expired');
  }

  const consumedAt = new Date();
  await trx
    .updateTable('e2ee_account_reauth_tokens')
    .set({ consumed_at: consumedAt })
    .where('token_id', '=', token.token_id)
    .executeTakeFirst();
  return {
    tokenId: String(token.token_id),
    consumedAt
  };
}

export async function createAccountReauthToken({
  userId,
  serverProfileId,
  password,
  purpose
}) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedPurpose = requireString(purpose, 'purpose');
  if (normalizedPurpose !== REPLACE_E2EE_IDENTITY_PURPOSE) {
    throw createCodedError('E2EE_REAUTH_TOKEN_INVALID', 'unsupported account reauth purpose');
  }
  const normalizedPassword = requireString(password, 'password');

  const created = await db().transaction().execute(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    const passwordHash = await requireCredentialPasswordHashInTransaction(trx, normalizedUserId);
    const passwordMatches = await verifyPassword({
      hash: passwordHash,
      password: normalizedPassword
    });
    if (!passwordMatches) {
      throw new Error('current password is incorrect');
    }

    const accountReauthToken = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + ACCOUNT_REAUTH_TOKEN_TTL_MS);
    await trx
      .insertInto('e2ee_account_reauth_tokens')
      .values({
        token_id: crypto.randomUUID(),
        token_hash: hashOpaqueToken(accountReauthToken),
        user_id: normalizedUserId,
        server_profile_id: normalizedServerProfileId,
        purpose: normalizedPurpose,
        expires_at: expiresAt,
        consumed_at: null
      })
      .execute();
    return { accountReauthToken, expiresAt };
  });

  return {
    serverProfileId: normalizedServerProfileId,
    purpose: normalizedPurpose,
    accountReauthToken: created.accountReauthToken,
    expiresAt: created.expiresAt.toISOString()
  };
}

import { parseZonedIsoInstant } from './serverDateTime.js';
import { db, isPostgres, sql } from './kyselyDb.js';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import { parseOpaqueId } from '../../shared/idFamilyContract.mjs';

export class InviteRedemptionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InviteRedemptionError';
    this.code = code;
  }
}

const INVITE_UNAVAILABLE_MESSAGE = 'That invite code is not available.';

function randomCode(length = 8) {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length).toUpperCase();
}

function normalizeInviteCodeInput(code, callerName) {
  return parseOpaqueId(code, `${callerName}.code`);
}

function normalizeInviteEmailInput(email, callerName) {
  if (typeof email !== 'string') {
    throw new TypeError(`${callerName} requires a string email`);
  }
  const trimmed = email.trim().toLowerCase();
  if (!trimmed) {
    throw new TypeError(`${callerName} requires a non-empty email`);
  }
  return trimmed;
}

function normalizeRestrictedEmailValue(restrictedEmail) {
  if (restrictedEmail === null || restrictedEmail === undefined) {
    return null;
  }
  if (typeof restrictedEmail !== 'string') {
    throw new TypeError('invite restrictedEmail must be a string or null');
  }
  const normalized = restrictedEmail.trim().toLowerCase();
  return normalized || null;
}

export async function createInvite({ 
  createdById, 
  code = null, 
  usageLimit = null, 
  expiresAt = null, 
  restrictedEmail = null 
}) {
  const inviteCode = code === null ? randomCode() : parseOpaqueId(code, 'invite.code');

  const inviteId = uuidv4();

  const insertData = {
    id: inviteId,
    code: inviteCode,
    status: 'ACTIVE',
    created_by_id: createdById,
    expires_at: expiresAt === null ? null : parseZonedIsoInstant(expiresAt, 'invite expiresAt'),
    usage_limit: usageLimit,
    usage_count: 0,
    restricted_email: normalizeRestrictedEmailValue(restrictedEmail)
  };
  
  const result = await db()
    .insertInto('invite_codes')
    .values(insertData)
    .returningAll()
    .executeTakeFirst();
  
  return result;
}

export async function listInvites({ status = null } = {}) {
  let query = db()
    .selectFrom('invite_codes')
    .selectAll()
    .orderBy('created_at', 'desc').orderBy('id', 'desc');
  
  if (status) {
    query = query.where('status', '=', status);
  }
  
  const invites = await query.execute();
  return invites;
}

export async function updateInvite(id, fields) {
  const ALLOWED_FIELDS = new Set(['status', 'expires_at', 'usage_limit', 'usage_count', 'restricted_email']);
  const sanitized = {};
  for (const [key, value] of Object.entries(fields)) {
    if (ALLOWED_FIELDS.has(key)) sanitized[key] = value;
  }
  if (Object.keys(sanitized).length === 0) return null;

  const updateData = {
    ...sanitized,
    ...(Object.hasOwn(sanitized, 'expires_at') && {
      expires_at: sanitized.expires_at === null ? null : parseZonedIsoInstant(sanitized.expires_at, 'invite expiresAt')
    }),
    ...(Object.hasOwn(sanitized, 'restricted_email') && {
      restricted_email: normalizeRestrictedEmailValue(sanitized.restricted_email)
    })
  };
  
  const result = await db()
    .updateTable('invite_codes')
    .set(updateData)
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirst();
  
  return result || null;
}

export async function revokeInvite(id) {
  return db().transaction().execute(async (trx) => {
    const invite = await trx.updateTable('invite_codes')
      .set({ status: 'REVOKED' }).where('id', '=', id)
      .returningAll().executeTakeFirst();
    if (invite) {
      await trx.deleteFrom('invite_code_redemptions')
        .where('invite_code_id', '=', id).where('state', '=', 'PENDING')
        .where('user_id', 'is', null).execute();
    }
    return invite ?? null;
  });
}

async function inviteRefusesPendingClaim(trx, inviteId, now) {
  const refused = await trx.selectFrom('invite_codes').select('id')
    .where('id', '=', inviteId)
    .where((eb) => eb.or([
      eb('status', 'in', ['REVOKED', 'EXPIRED']),
      eb.and([eb('expires_at', 'is not', null), eb('expires_at', '<=', now)])
    ])).executeTakeFirst();
  return Boolean(refused);
}

async function selectInviteForConsumption(trx, normalizedCode) {
  let query = trx
    .selectFrom('invite_codes')
    .selectAll()
    .where('code', '=', normalizedCode);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  return query.executeTakeFirst();
}

async function consumeInvite({ code, email, userId, state, callerName }) {
  const normalizedCode = normalizeInviteCodeInput(code, callerName);
  const normalizedEmail = normalizeInviteEmailInput(email, callerName);
  const now = new Date();

  const result = await db().transaction().execute(async (trx) => {
    const invite = await selectInviteForConsumption(trx, normalizedCode);
    if (!invite) {
      throw new InviteRedemptionError('INVITE_CODE_UNAVAILABLE', INVITE_UNAVAILABLE_MESSAGE);
    }

    const existingRedemption = await trx
      .selectFrom('invite_code_redemptions')
      .selectAll()
      .where('invite_code_id', '=', invite.id)
      .where('redeeming_email', '=', normalizedEmail)
      .executeTakeFirst();

    if (existingRedemption?.state === 'PENDING' && state === 'PENDING') {
      if (await inviteRefusesPendingClaim(trx, invite.id, now)) {
        await trx.deleteFrom('invite_code_redemptions').where('id', '=', existingRedemption.id)
          .where('state', '=', 'PENDING').where('user_id', 'is', null).execute();
        return { refused: true };
      }
      return { invite, redemption: existingRedemption };
    }
    if (existingRedemption) {
      throw new InviteRedemptionError(
        'INVITE_CODE_ALREADY_REDEEMED',
        'That invite code has already been redeemed by this account.'
      );
    }

    const consumed = await trx
      .updateTable('invite_codes')
      .set({
        usage_count: sql`usage_count + 1`,
        status: sql`CASE WHEN usage_limit IS NOT NULL AND usage_count + 1 >= usage_limit THEN 'DEPLETED' ELSE status END`
      })
      .where('code', '=', normalizedCode)
      .where('status', '=', 'ACTIVE')
      .where((eb) => eb.or([
        eb('expires_at', 'is', null),
        eb('expires_at', '>', now)
      ]))
      .where((eb) => eb.or([
        eb('usage_limit', 'is', null),
        eb('usage_count', '<', eb.ref('usage_limit'))
      ]))
      .where((eb) => eb.or([
        eb('restricted_email', 'is', null),
        eb(sql`lower(restricted_email)`, '=', normalizedEmail)
      ]))
      .returningAll()
      .executeTakeFirst();

    if (!consumed) {
      throw new InviteRedemptionError('INVITE_CODE_UNAVAILABLE', INVITE_UNAVAILABLE_MESSAGE);
    }

    const redemptionId = uuidv4();
    const redemption = await trx
      .insertInto('invite_code_redemptions')
      .values({
        id: redemptionId,
        invite_code_id: consumed.id,
        user_id: userId,
        redeeming_email: normalizedEmail,
        state
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { invite: consumed, redemption };
  });
  if (result.refused) {
    throw new InviteRedemptionError('INVITE_CODE_UNAVAILABLE', INVITE_UNAVAILABLE_MESSAGE);
  }
  return result;
}

export async function claimInviteForSignup({ code, email }) {
  const result = await consumeInvite({
    code,
    email,
    userId: null,
    state: 'PENDING',
    callerName: 'claimInviteForSignup'
  });
  return result.redemption;
}

export async function findPendingInviteSignupClaimInTransaction(trx, { email }) {
  return trx.selectFrom('invite_code_redemptions').selectAll()
    .where('redeeming_email', '=', normalizeInviteEmailInput(email, 'findPendingInviteSignupClaimInTransaction'))
    .where('state', '=', 'PENDING').where('user_id', 'is', null)
    .orderBy('redeemed_at', 'desc').orderBy('id', 'desc').executeTakeFirst();
}

export async function finalizeInviteSignupClaimInTransaction(trx, { claimId, userId, email }) {
  if (typeof claimId !== 'string' || !claimId) {
    throw new TypeError('finalizeInviteSignupClaimInTransaction requires a non-empty claimId');
  }
  if (typeof userId !== 'string' || !userId) {
    throw new TypeError('finalizeInviteSignupClaimInTransaction requires a non-empty userId');
  }
  const normalizedEmail = normalizeInviteEmailInput(email, 'finalizeInviteSignupClaimInTransaction');
  const claim = await trx.selectFrom('invite_code_redemptions').selectAll()
    .where('id', '=', claimId).where('redeeming_email', '=', normalizedEmail).executeTakeFirst();
  if (claim?.state === 'FINALIZED' && claim.user_id === userId) {
    return { outcome: 'finalized', redemption: claim };
  }
  if (claim?.state !== 'PENDING' || claim.user_id !== null) {
    throw new InviteRedemptionError('INVITE_SIGNUP_CLAIM_INVALID', 'The signup invite claim is invalid.');
  }
  let inviteQuery = trx.selectFrom('invite_codes').select('id').where('id', '=', claim.invite_code_id);
  if (isPostgres()) inviteQuery = inviteQuery.forUpdate();
  await inviteQuery.executeTakeFirstOrThrow();
  if (await inviteRefusesPendingClaim(trx, claim.invite_code_id, new Date())) {
    await trx.deleteFrom('invite_code_redemptions').where('id', '=', claimId)
      .where('state', '=', 'PENDING').where('user_id', 'is', null).execute();
    return { outcome: 'refused' };
  }
  const redemption = await trx.updateTable('invite_code_redemptions')
    .set({ user_id: userId, state: 'FINALIZED' })
    .where('id', '=', claimId).where('redeeming_email', '=', normalizedEmail)
    .where('state', '=', 'PENDING').where('user_id', 'is', null)
    .returningAll().executeTakeFirstOrThrow();
  return { outcome: 'finalized', redemption };
}

export async function releaseUnusedInviteSignupClaim({ claimId }) {
  return db().transaction().execute(async (trx) => {
    const claim = await trx.selectFrom('invite_code_redemptions').selectAll().where('id', '=', claimId).executeTakeFirst();
    if (claim?.state !== 'PENDING' || claim.user_id !== null) return 'absent';
    let inviteQuery = trx.selectFrom('invite_codes').select('id').where('id', '=', claim.invite_code_id);
    if (isPostgres()) inviteQuery = inviteQuery.forUpdate();
    await inviteQuery.executeTakeFirstOrThrow();
    const user = await trx.selectFrom('user').select('id').where(sql`lower(email)`, '=', claim.redeeming_email).executeTakeFirst();
    if (user) return 'kept';
    const deleted = await trx.deleteFrom('invite_code_redemptions').where('id', '=', claimId)
      .where('state', '=', 'PENDING').where('user_id', 'is', null).executeTakeFirst();
    if (Number(deleted.numDeletedRows) === 0) return 'absent';
    await trx.updateTable('invite_codes').set({
      usage_count: sql`usage_count - 1`,
      status: sql`CASE WHEN status = 'DEPLETED' THEN 'ACTIVE' ELSE status END`
    }).where('id', '=', claim.invite_code_id).execute();
    return 'released';
  });
}

export async function redeemInvite({ code, userId, email }) {
  if (typeof userId !== 'string' || !userId) {
    throw new TypeError('redeemInvite requires a non-empty userId');
  }
  const result = await consumeInvite({
    code,
    email,
    userId: userId,
    state: 'FINALIZED',
    callerName: 'redeemInvite'
  });
  return result.invite;
}

export async function getInviteByCode(code) {
  const invite = await db()
    .selectFrom('invite_codes')
    .selectAll()
    .where('code', '=', code)
    .executeTakeFirst();

  return invite;
}

export async function getInviteRedemptions(inviteId) {
  const redemptions = await db()
    .selectFrom('invite_code_redemptions as r')
    .leftJoin('user as u', 'u.id', 'r.user_id')
    .select([
      'r.id',
      'r.user_id',
      'r.redeemed_at',
      'u.name as user_name',
      'u.email as user_email'
    ])
    .where('r.invite_code_id', '=', inviteId)
    .orderBy('r.redeemed_at', 'desc').orderBy('r.id', 'desc')
    .execute();
  
  return redemptions;
}

export async function deleteInvite(id) {
  const result = await db()
    .deleteFrom('invite_codes')
    .where('id', '=', id)
    .executeTakeFirst();
  
  return Number(result.numDeletedRows || 0) > 0;
}

export async function expireOldInvites() {
  const result = await db()
    .updateTable('invite_codes')
    .set({
      status: 'EXPIRED'
    })
    .where('expires_at', '<', new Date())
    .where('status', '=', 'ACTIVE')
    .executeTakeFirst();
  
  return Number(result.numUpdatedRows || 0);
}

export default {
  InviteRedemptionError,
  createInvite,
  listInvites,
  updateInvite,
  revokeInvite,
  claimInviteForSignup,
  finalizeInviteSignupClaimInTransaction,
  findPendingInviteSignupClaimInTransaction,
  releaseUnusedInviteSignupClaim,
  redeemInvite,
  getInviteByCode,
  getInviteRedemptions,
  deleteInvite,
  expireOldInvites
};

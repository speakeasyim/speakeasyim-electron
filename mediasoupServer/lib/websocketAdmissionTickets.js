import crypto from 'node:crypto';
import { parseBetterAuthId, parseBase64UrlId } from '../../shared/idFamilyContract.mjs';
import { db } from './kyselyDb.js';

const TICKET_TTL_MS = 30_000;
const TICKET_PROTOCOL_PREFIX = 'speakeasy-ticket.';

function hashTicket(ticket) {
  return crypto.createHash('sha256').update(ticket).digest('hex');
}

export async function issueWebSocketAdmissionTicket({ sessionId, userId }) {
  const normalizedSessionId = parseBetterAuthId(sessionId, 'WebSocket admission sessionId');
  const normalizedUserId = parseBetterAuthId(userId, 'WebSocket admission userId');
  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + TICKET_TTL_MS);
  await db().transaction().execute(async (trx) => {
    await trx.deleteFrom('websocket_admission_tickets').where('expires_at', '<=', new Date()).execute();
    await trx.insertInto('websocket_admission_tickets').values({
      ticket_hash: hashTicket(ticket),
      session_id: normalizedSessionId,
      user_id: normalizedUserId,
      expires_at: expiresAt,
      created_at: new Date()
    }).execute();
  });
  return Object.freeze({ ticket, expiresAt: expiresAt.toISOString() });
}

export function parseWebSocketAdmissionProtocol(headerValue) {
  const protocols = String(headerValue || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (protocols.length !== 1 || !protocols[0].startsWith(TICKET_PROTOCOL_PREFIX)) {
    throw new Error('WebSocket admission requires one exact ticket protocol');
  }
  const ticket = protocols[0].slice(TICKET_PROTOCOL_PREFIX.length);
  return parseBase64UrlId(ticket, 'WebSocket admission ticket');
}

export async function consumeWebSocketAdmissionTicket(ticket) {
  parseBase64UrlId(ticket, 'WebSocket admission ticket');
  const now = new Date();
  const result = await db().deleteFrom('websocket_admission_tickets')
    .where('ticket_hash', '=', hashTicket(ticket))
    .where('expires_at', '>', now)
    .returning(['session_id', 'user_id'])
    .executeTakeFirst();
  if (!result) {
    throw new Error('WebSocket admission ticket is invalid, expired, or already consumed');
  }
  const session = await db().selectFrom('session')
    .select(['id', 'userId', 'expiresAt'])
    .where('id', '=', result.session_id)
    .executeTakeFirst();
  if (
    !session
    || String(session.userId) !== String(result.user_id)
    || !Number.isFinite(new Date(session.expiresAt).getTime())
    || new Date(session.expiresAt).getTime() <= now.getTime()
  ) {
    throw new Error('WebSocket admission session is invalid or expired');
  }
  return Object.freeze({ sessionId: parseBetterAuthId(result.session_id, 'WebSocket admission sessionId'), userId: parseBetterAuthId(result.user_id, 'WebSocket admission userId') });
}

export function toWebSocketAdmissionProtocol(ticket) {
  return `${TICKET_PROTOCOL_PREFIX}${ticket}`;
}

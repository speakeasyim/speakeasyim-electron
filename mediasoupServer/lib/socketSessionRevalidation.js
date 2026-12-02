import { PASSWORD_CHANGE_REFUSAL } from '../../shared/websocketAdmissionContract.mjs';
import { encodeAuthDate } from './serverDateTime.js';
import { AUTH_SESSION_EXPIRES_IN_SECONDS, AUTH_SESSION_UPDATE_AGE_SECONDS, AUTH_SESSION_NOT_REMEMBERED_SECONDS } from './authSessionPolicy.js';
import { db } from './kyselyDb.js';
import { peerConnections, closePeerSocket } from './mediasoup/peerManager.js';
import { resolveAccountAccess } from './accountAccess.js';

export const SOCKET_SESSION_REVALIDATION_CLOSE_CODE = 4402;
export const SOCKET_SESSION_REVALIDATION_CLOSE_REASON = 'Session expired - refresh and reconnect';

function isFullLengthSession(row) {
  const expiresAtMs = new Date(row.expiresAt).getTime();
  const updatedAtMs = new Date(row.updatedAt).getTime();
  return Number.isFinite(expiresAtMs) && Number.isFinite(updatedAtMs)
    && expiresAtMs - updatedAtMs > (AUTH_SESSION_NOT_REMEMBERED_SECONDS + 3600) * 1000;
}

export function selectSlidableSessionIds({ sessionRows, nowMs }) {
  return sessionRows.filter(row => isFullLengthSession(row)
    && new Date(row.expiresAt).getTime() - AUTH_SESSION_EXPIRES_IN_SECONDS * 1000
      + AUTH_SESSION_UPDATE_AGE_SECONDS * 1000 <= nowMs).map(row => String(row.id));
}

export function selectRevokedSessionPeers({ peers, sessionRows, slidSessionIds, nowMs }) {
  const rowsById = new Map(sessionRows.map(row => [String(row.id), row]));
  const slid = new Set(slidSessionIds);
  const revoked = [];
  for (const peer of peers) {
    const sessionId = peer.sessionId ?? '';
    if (!sessionId) continue;
    const row = rowsById.get(sessionId);
    if (!row) {
      revoked.push({ peerId: peer.peerId, sessionId, reason: 'session-row-missing' });
      continue;
    }
    const expiresAtMs = new Date(row.expiresAt).getTime();
    if ((!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) && !slid.has(sessionId) && !isFullLengthSession(row)) {
      revoked.push({ peerId: peer.peerId, sessionId, reason: 'session-expired' });
    }
  }
  return revoked;
}

export function selectAccessRevokedPeerIds({ peers, accessModes }) {
  const revokedPeerIds = [];
  for (const peer of peers) {
    const accessMode = accessModes.get(peer.userId);
    const cleanupModeMismatch = accessMode === 'account_deletion_cleanup'
      && peer.accountAccessMode !== 'account_deletion_cleanup';
    if (!accessModes.has(peer.userId) || accessMode === 'denied' || accessMode === 'password_change_required' || cleanupModeMismatch) {
      revokedPeerIds.push(peer.peerId);
    }
  }
  return revokedPeerIds;
}

function listSessionBoundPeers() {
  const peers = [];
  for (const [peerId, peerInfo] of peerConnections.entries()) {
    const sessionId = (peerInfo?.socket?.authenticatedSessionId ?? '');
    if (sessionId) {
      peers.push({
        peerId,
        sessionId,
        userId: String(peerInfo?.socket?.user?.id || ''),
        accountAccessMode: peerInfo.socket.accountAccessMode
      });
    }
  }
  return peers;
}

export async function closeSocketsWithRevokedSessions() {
  const peers = listSessionBoundPeers();
  if (peers.length === 0) {
    return { checkedPeerCount: 0, closedPeerCount: 0, slidSessionCount: 0 };
  }

  const sessionIds = Array.from(new Set(peers.map((peer) => peer.sessionId)));
  const sessionRows = await db()
    .selectFrom('session')
    .select(['id', 'expiresAt', 'updatedAt'])
    .where('id', 'in', sessionIds)
    .execute();
  const userIds = Array.from(new Set(peers.map((peer) => peer.userId).filter(Boolean)));
  const accessModes = new Map(await Promise.all(userIds.map(async (userId) => [
    userId,
    (await resolveAccountAccess(userId)).mode
  ])));

  const nowMs = Date.now();
  const slid = selectSlidableSessionIds({ sessionRows, nowMs });
  if (slid.length) {
    await db().updateTable('session')
      .set({ expiresAt: encodeAuthDate(new Date(nowMs + AUTH_SESSION_EXPIRES_IN_SECONDS * 1000)), updatedAt: encodeAuthDate(new Date(nowMs)) })
      .where('id', 'in', slid).execute();
  }
  const accessRevokedPeerIds = new Set(selectAccessRevokedPeerIds({ peers, accessModes }));
  const expired = selectRevokedSessionPeers({
    peers: peers.filter((peer) => !accessRevokedPeerIds.has(peer.peerId)),
    sessionRows,
    slidSessionIds: slid,
    nowMs
  });
  let closedPeerCount = 0;
  for (const entry of expired) {
    const closed = closePeerSocket(entry.peerId, {
      code: SOCKET_SESSION_REVALIDATION_CLOSE_CODE,
      reason: SOCKET_SESSION_REVALIDATION_CLOSE_REASON
    });
    if (closed) {
      closedPeerCount += 1;
    }
  }
  for (const peer of peers) {
    if (!accessRevokedPeerIds.has(peer.peerId)) continue;
    const reason = accessModes.get(peer.userId) === 'password_change_required' ? PASSWORD_CHANGE_REFUSAL.code : 'Account access revoked';
    const closed = closePeerSocket(peer.peerId, { code: 4403, reason });
    if (closed) {
      closedPeerCount += 1;
    }
  }

  return { checkedPeerCount: peers.length, closedPeerCount, slidSessionCount: slid.length };
}

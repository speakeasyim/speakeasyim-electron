import { afterAuthorityCommit, assertAuthorityWriteTransaction, beforeAuthorityCommit } from './e2eeDelivery/transactionInfra.js';
import { assertRoomAuthorityHead } from '../../shared/e2eeDeliveryContract.mjs';
import { logAuthorityDecisionNow } from './authorityDecisionLog.js';
import Logger from './Logger.js';
import { sql } from './kyselyDb.js';

const logger = new Logger('RoomAuthorityHeads');
const ROOM_AUTHORITY_HEAD_FINALIZER = 'room-authority-heads';
const recordedRoomsByTransaction = new WeakMap();
const publicationChains = new Map();

export async function recordRoomAuthorityHeadInTransaction(trx, { roomId }) {
  assertAuthorityWriteTransaction(trx);
  let recorded = recordedRoomsByTransaction.get(trx);
  if (!recorded) {
    recorded = { leafHoldersByRoomId: new Map(), heads: null };
    recordedRoomsByTransaction.set(trx, recorded);
    beforeAuthorityCommit(trx, ROOM_AUTHORITY_HEAD_FINALIZER, async () => {
      const heads = [];
      for (const [recordedRoomId, leafHolders] of recorded.leafHoldersByRoomId) {
        heads.push({ head: await readRoomAuthorityHeadInTransaction(trx, recordedRoomId), leafHolders });
      }
      recorded.heads = heads;
    });
    afterAuthorityCommit(trx, () => {
      for (const { head, leafHolders } of recorded.heads) appendRoomAuthorityHeadPublication(head, leafHolders);
    });
  }
  if (recorded.heads) throw new Error('Room authority head recorded after its finalizer ran');
  if (recorded.leafHoldersByRoomId.has(roomId)) return;
  const holders = await trx.selectFrom('e2ee_room_mls_members').select(['user_id', 'device_id'])
    .where('room_id', '=', roomId).where('member_state', '=', 'active').execute();
  recorded.leafHoldersByRoomId.set(roomId, holders.map(holder => ({ userId: String(holder.user_id), deviceId: String(holder.device_id) })));
}

function appendRoomAuthorityHeadPublication(head, leafHolders) {
  const { roomId } = head;
  const previous = publicationChains.get(roomId) ?? Promise.resolve();
  const link = previous.then(() => publishRoomAuthorityHead(head, leafHolders)).catch(error => logRoomAuthorityHeadFailure(roomId, error));
  publicationChains.set(roomId, link);
  void link.then(() => {
    if (publicationChains.get(roomId) === link) publicationChains.delete(roomId);
  });
}

async function readRoomAuthorityHeadInTransaction(trx, roomId) {
  const scope = await trx.selectFrom('e2ee_room_authority_scopes')
    .select(['server_profile_id', 'room_incarnation_id', sql`CAST(authority_revision AS TEXT)`.as('authority_revision')])
    .where('room_id', '=', roomId).executeTakeFirst();
  if (!scope) throw Object.assign(new Error('Room authority head requires a room authority scope'), { code: 'E2EE_ROOM_AUTHORITY_SCOPE_MISSING' });
  const group = await trx.selectFrom('e2ee_conversation_groups').select(['mls_group_id', 'epoch'])
    .where('room_id', '=', roomId).executeTakeFirst();
  return assertRoomAuthorityHead({
    serverProfileId: String(scope.server_profile_id),
    roomId,
    roomIncarnationId: String(scope.room_incarnation_id),
    serverAuthorityRevision: String(scope.authority_revision),
    roomMlsGroupId: group ? Buffer.from(group.mls_group_id).toString('base64url') : null,
    roomMlsEpoch: group ? Number(group.epoch) : null
  });
}

async function roomAuthorityHeadAudience(roomId, leafHolders) {
  const { listConnectedE2eeDevices } = await import('./e2eeSocketEvents.js');
  const { evaluateRoomAccess } = await import('./conversationAccessService.js');
  const targets = new Map(leafHolders.map(holder => [holder.deviceId, holder]));
  const readAccessByUserId = new Map();
  for (const device of listConnectedE2eeDevices()) {
    if (!readAccessByUserId.has(device.userId)) {
      const access = await evaluateRoomAccess({ userId: device.userId, roomId, action: 'read', surface: 'e2ee_room_authority_head' });
      readAccessByUserId.set(device.userId, access.allowed === true);
    }
    if (readAccessByUserId.get(device.userId)) targets.set(device.deviceId, device);
  }
  return [...targets.values()];
}

async function publishRoomAuthorityHead(head, leafHolders) {
  const { roomId } = head;
  const targets = await roomAuthorityHeadAudience(roomId, leafHolders);
  const { broadcastE2eeEventToCommittedMailboxTargets, hasOpenE2eeDeviceSocket } = await import('./e2eeSocketEvents.js');
  let outcome = 'sent';
  try {
    await broadcastE2eeEventToCommittedMailboxTargets({ targets, event: 'e2eeRoomAuthorityHead', data: head, excludeSocket: null });
  } catch (error) {
    if (error?.code !== 'E2EE_COMMITTED_MAILBOX_FANOUT_FAILED' || error.failedDeviceIds.some(deviceId => hasOpenE2eeDeviceSocket(deviceId))) throw error;
    outcome = 'partial';
    logger.debug('Room authority head missed closed device sockets; their reconnect resumes the room', { roomId, failedDeviceIds: error.failedDeviceIds });
  }
  logAuthorityDecisionNow('emitted', {
    event: 'head_published', roomId, roomIncarnationId: head.roomIncarnationId, serverAuthorityRevision: head.serverAuthorityRevision,
    roomMlsGroupId: head.roomMlsGroupId, roomMlsEpoch: head.roomMlsEpoch === null ? null : String(head.roomMlsEpoch),
    outcome, recipientCount: String(targets.length), recipientDeviceIds: targets.map(target => target.deviceId)
  });
}

function logRoomAuthorityHeadFailure(roomId, error) {
  logger.error('Room authority head publication failed after commit', { roomId, code: error?.code ?? null, error: error?.message || String(error) });
}

import { db } from './kyselyDb.js';
import { assertAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { computeRoomAuthorityMutationImpact, impactDigest, computeRoomAuthorityMutationImpactInTransaction } from './conversationAccessService.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction, captureRoomSecurityMutationInTransaction } from './e2eeRoomAuthorityTransitions.js';
import { markRoomLeavesForRemovalInTransaction, keepRoomLeavesOfRegrantedUsersInTransaction } from './e2eeDelivery/mlsLifecycleKernel.js';
import { stopForwardingAfterCommit } from './mediaForwardingCutoff.js';

async function roomsWithRevokedLeaf(trx, impact, lost) {
  const candidates = [...impact.revokedReadUsersByRoom].filter(([roomId]) => !lost.has(roomId));
  if (candidates.length === 0) return [];
  const leaves = await trx.selectFrom('e2ee_room_mls_members').select(['room_id', 'user_id'])
    .where('room_id', 'in', candidates.map(([roomId]) => roomId))
    .where('member_state', '=', 'active')
    .where('removal_required_reason', 'is', null)
    .execute();
  return candidates
    .filter(([roomId, userIds]) => leaves.some((leaf) => leaf.room_id === roomId && userIds.has(leaf.user_id)))
    .map(([roomId]) => roomId);
}

export async function prepareRoomAccessMutationInTransaction(trx, args) {
  assertAuthorityWriteTransaction(trx);
  if (!Object.hasOwn(args, 'expectedImpactDigest')) throw new TypeError('expectedImpactDigest must be named');
  const impact = await computeRoomAuthorityMutationImpactInTransaction(trx, args);
  if (args.expectedImpactDigest !== null) {
    requireExpectedImpactDigest(args.expectedImpactDigest);
    if (impactDigest(impact) !== args.expectedImpactDigest) {
      const error = new Error('Who loses access changed; review again');
      error.code = 'ADMIN_ACCESS_IMPACT_CHANGED';
      error.preview = await describeRoomAccessImpact(trx, impact, args.proposal);
      throw error;
    }
  }
  const lost = new Set(impact.lostRoomIds);
  const securedRoomIds = [...impact.lostRoomIds, ...await roomsWithRevokedLeaf(trx, impact, lost)];
  const grants = impact.changedRoomIds.filter((roomId) => !lost.has(roomId));
  if (grants.length) await cancelHeldRoomTurnsInTransaction(trx, { roomIds: grants, reason: 'authority_mutation' });
  for (const roomId of securedRoomIds) {
    const room = await trx.selectFrom('rooms').select('is_private').where('id', '=', roomId).executeTakeFirstOrThrow();
    const revokedReadUserIds = [...(impact.revokedReadUsersByRoom.get(roomId) || [])];
    await captureRoomSecurityMutationInTransaction(trx, { roomIds: [roomId] });
    if (revokedReadUserIds.length && room.is_private !== true && room.is_private !== 1) {
      await markRoomLeavesForRemovalInTransaction(trx, { roomId, userIds: revokedReadUserIds });
    }
    const lostMediaUserIds = [...(impact.lostMediaUsersByRoom.get(roomId) || [])];
    stopForwardingAfterCommit(trx, { targets: lostMediaUserIds.map((userId) => ({ roomId, userId })), reason: 'room-access-revoked' });
  }
  for (const [roomId, userIds] of impact.gainedReadUsersByRoom) {
    await keepRoomLeavesOfRegrantedUsersInTransaction(trx, { roomId, userIds: [...userIds] });
  }
  return { roomIds: impact.changedRoomIds, gainedReadUsersByRoom: impact.gainedReadUsersByRoom };
}

export async function finishRoomAccessMutationInTransaction(trx, effects) {
  assertAuthorityWriteTransaction(trx);
  if (effects.roomIds.length) await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: effects.roomIds });
}

export function requireExpectedImpactDigest(value) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError('expectedImpactDigest is required');
  return value;
}

async function describeRoomAccessImpact(queryDb, impact, proposal) {
  const roomIds = [...impact.lostUsersByRoom.keys()];
  const userIds = [...new Set([...impact.lostUsersByRoom.values()].flatMap((users) => [...users]))];
  const rooms = roomIds.length ? await queryDb.selectFrom('rooms').select(['id', 'name', 'is_private']).where('id', 'in', roomIds).execute() : [];
  const users = userIds.length ? await queryDb.selectFrom('user as u').leftJoin('user_profiles as p', 'p.user_id', 'u.id')
    .select(['u.id', 'u.name', 'p.display_name']).where('u.id', 'in', userIds).execute() : [];
  const labels = new Map(users.map((user) => [user.id, user.display_name ?? user.name]));
  const preview = {
    impactDigest: impactDigest(impact),
    lostRooms: rooms.map((room) => ({ roomId: room.id, name: room.name, isPrivate: room.is_private === true || room.is_private === 1,
      users: [...impact.lostUsersByRoom.get(room.id)].sort().map((userId) => ({ userId, label: labels.get(userId) })) })),
    affectedUserCount: userIds.length,
    endsCalls: [...impact.lostMediaUsersByRoom.values()].some((users) => users.size > 0),
    sessionsRevoked: proposal.profile?.status === 'SUSPENDED'
  };
  return preview;
}

export async function previewRoomAccessMutation(args) {
  const queryDb = db();
  return describeRoomAccessImpact(queryDb, await computeRoomAuthorityMutationImpact(queryDb, args), args.proposal);
}

import { settleHistoryTransfersForUntrustedDevicesInTransaction } from './e2eeDelivery/historyTransfer.js';
import crypto from 'crypto';
import { sql } from 'kysely';
import { isPostgres } from './kyselyDb.js';
import { listRoomIdsWithAccess } from './conversationAccessService.js';
import { assertConversationMlsAuthorityChangeAllowed } from './e2eeRoomMutationGuards.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { resolveUserAuthorityRoomIdsInTransaction } from './e2eeAuthoritySubjects.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction, captureRoomSecurityMutationInTransaction } from './e2eeRoomAuthorityTransitions.js';
import { recordDeviceTrustEpochChange } from './privateRoomMembership/membershipEffects.js';
import { insertDelegationCertificateInTransaction } from './e2eeRootAuthorityDb.js';
import {
  E2EE_DEVICE_TRUST_STATE,
  activeRootResponse,
  assertDevicePersistenceReady,
  createCodedError,
  encodeBase64Url,
  lockE2eeRootAuthorityInTransaction,
  lockForUpdate,
  mapDeviceRow,
  normalizeDevicePayloadInTransaction,
  requireDeviceMatchesActiveRoot,
  requireServerProfileIdMatchesInTransaction,
  requireString,
  requireUuid,
  toIsoString
} from './e2eeDeviceCredentialDb.js';
import { consumeAccountReauthTokenInTransaction } from './e2eeAccountReauthDb.js';
import {
  E2EE_CIPHERSUITE,
  E2EE_MLS_PROTOCOL_VERSION,
  E2EE_PROTOCOL
} from './e2eeServerProfileDb.js';
import {
  REGISTER_RECOVERED_DEVICE_FIELDS,
  assertExactObject,
  assertPlainObject,
  assertRecoveryPersistenceReady,
  requireSafeInteger
} from './e2eeRecovery/contracts.js';
import {
  consumeRecoveryLoginTokenInTransaction,
  consumeThresholdRecoveryApprovalInTransaction,
  incrementAuditCounter,
  insertRecoverySecurityNotice,
  requireAttemptAllowed,
  requireRecoveryAuthGateSatisfied,
  requireRecoveryProviderCheckSatisfied
} from './e2eeRecovery/authGates.js';
import { lockRecoveryOpaqueAdmission } from './e2eeRecovery/opaqueOperations.js';
import { abandonRecoveryKeyReplacements } from './e2eeRecovery/keyReplacement.js';

const LINK_REQUEST_STATUS = Object.freeze({
  PENDING: 'pending',
  REJECTED: 'rejected'
});
const REPLACE_E2EE_IDENTITY_PURPOSE = 'replace-e2ee-identity';
const IDENTITY_REPLACEMENT_CERT_REVOCATION_KIND = 'root_delegation_certificate_revoked_by_identity_replacement_v1';

function toJsonValueColumn(value) {
  return JSON.stringify(value);
}

function fromJsonValueColumn(value, label) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      throw new Error(`${label} is invalid JSON: ${error.message}`);
    }
  }
  return value;
}

function mapIdentityReplacementIntent(row) {
  const oldDeviceIds = fromJsonValueColumn(row.old_device_ids_json, 'identity replacement old_device_ids_json');
  const affectedRoomIds = fromJsonValueColumn(row.affected_room_ids_json, 'identity replacement affected_room_ids_json');
  if (!Array.isArray(oldDeviceIds) || !Array.isArray(affectedRoomIds)) {
    throw new Error('identity replacement intent JSON arrays are invalid');
  }
  return {
    replacementId: String(row.replacement_id),
    serverProfileId: String(row.server_profile_id),
    userId: String(row.user_id),
    replacementDeviceId: String(row.replacement_device_id),
    status: String(row.status),
    previousUserIdentityRoot: row.previous_root_public_key === null
      ? null
      : {
        userId: String(row.user_id),
        serverProfileId: String(row.server_profile_id),
        rootPublicKey: String(row.previous_root_public_key),
        generation: Number(row.previous_root_generation),
        activatedByDeviceId: null,
        activatedAt: null,
        createdAt: null
      },
    replacementUserIdentityRoot: {
      userId: String(row.user_id),
      serverProfileId: String(row.server_profile_id),
      rootPublicKey: String(row.replacement_root_public_key),
      generation: Number(row.replacement_root_generation),
      activatedByDeviceId: String(row.replacement_device_id),
      activatedAt: null,
      createdAt: null
    },
    oldDeviceIds: oldDeviceIds.map(String).sort(),
    affectedRoomIds: affectedRoomIds.map(String).sort(),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

function mapIdentityReplacementRoom(row) {
  const oldDeviceIds = fromJsonValueColumn(row.old_device_ids_json, 'identity replacement room old_device_ids_json');
  const oldLeafIndexes = fromJsonValueColumn(row.old_leaf_indexes_json, 'identity replacement room old_leaf_indexes_json');
  if (!Array.isArray(oldDeviceIds) || !Array.isArray(oldLeafIndexes)) {
    throw new Error('identity replacement room JSON arrays are invalid');
  }
  return {
    replacementId: String(row.replacement_id),
    roomId: String(row.room_id),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    replacementDeviceId: String(row.replacement_device_id),
    state: String(row.state),
    oldDeviceIds: oldDeviceIds.map(String).sort(),
    oldLeafIndexes: oldLeafIndexes.map(Number).sort((left, right) => left - right),
    joinEventId: row.join_event_id === null ? null : Number(row.join_event_id),
    noticeEventId: row.notice_event_id === null ? null : Number(row.notice_event_id),
    removeEventId: row.remove_event_id === null ? null : Number(row.remove_event_id),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

async function lockIdentityCeremonyInTransaction(trx, { userId, serverProfileId }) {
  if (isPostgres()) {
    const lockKey = `e2ee-identity-ceremony:${userId}:${serverProfileId}`;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx);
  }
}

async function discoverPendingIdentityReplacementIntent(trx, { userId, serverProfileId }) {
  return await trx
    .selectFrom('e2ee_identity_replacement_intents')
    .selectAll()
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('status', '=', 'pending')
    .executeTakeFirst();
}

async function discoverActiveMembershipRoomIds(trx, { userId }) {
  const rows = await trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .select(['member.room_id as room_id'])
    .distinct()
    .where('member.user_id', '=', userId)
    .where('device.user_id', '=', userId)
    .where('member.member_state', '=', 'active')
    .where('device.trust_state', 'in', [
      E2EE_DEVICE_TRUST_STATE.TRUSTED,
      E2EE_DEVICE_TRUST_STATE.REPLACEMENT_PENDING,
      E2EE_DEVICE_TRUST_STATE.REVOKED
    ])
    .execute();
  return rows.map((row) => String(row.room_id)).sort();
}

async function lockRoomConversationsInOrder(trx, roomIds) {
  const sortedRoomIds = Array.from(new Set(roomIds.map(String))).sort();
  if (sortedRoomIds.length === 0) {
    return [];
  }
  const rows = await lockForUpdate(trx
    .selectFrom('rooms')
    .select(['id'])
    .where('id', 'in', sortedRoomIds)
    .orderBy('id', 'asc'))
    .execute();
  if (rows.length !== sortedRoomIds.length) {
    throw createCodedError('E2EE_IDENTITY_REPLACEMENT_RETRY', 'replacement room set changed; retry the ceremony');
  }
  return sortedRoomIds;
}

async function loadActiveMembershipRows(trx, { userId, lockedRoomIds }) {
  const rows = await trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .select([
      'member.room_id as room_id',
      'member.mls_group_id as mls_group_id',
      'member.device_id as device_id',
      'member.leaf_index as leaf_index'
    ])
    .where('member.user_id', '=', userId)
    .where('device.user_id', '=', userId)
    .where('member.member_state', '=', 'active')
    .where('device.trust_state', 'in', [
      E2EE_DEVICE_TRUST_STATE.TRUSTED,
      E2EE_DEVICE_TRUST_STATE.REPLACEMENT_PENDING,
      E2EE_DEVICE_TRUST_STATE.REVOKED
    ])
    .orderBy('member.room_id', 'asc')
    .orderBy('member.device_id', 'asc')
    .execute();
  const locked = new Set(lockedRoomIds);
  if (rows.some((row) => !locked.has(String(row.room_id)))) {
    throw createCodedError('E2EE_IDENTITY_REPLACEMENT_RETRY', 'replacement room set changed; retry the ceremony');
  }
  return await excludeUnreadableRooms(trx, { userId, rows });
}

async function excludeUnreadableRooms(trx, { userId, rows }) {
  const roomIds = Array.from(new Set(rows.map((row) => String(row.room_id))));
  const readableRoomIds = new Set(await listRoomIdsWithAccess({
    userId,
    roomIds,
    action: 'read',
    surface: 'e2ee_identity_replacement_room_set',
    queryDb: trx
  }));
  return rows.filter((row) => readableRoomIds.has(String(row.room_id)));
}

async function lockIntentAndRoomRowsInOrder(trx, { replacementId, userId, serverProfileId }) {
  const intent = await lockForUpdate(trx
    .selectFrom('e2ee_identity_replacement_intents')
    .selectAll()
    .where('replacement_id', '=', replacementId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId))
    .executeTakeFirst();
  const rooms = await lockForUpdate(trx
    .selectFrom('e2ee_identity_replacement_rooms')
    .selectAll()
    .where('replacement_id', '=', replacementId)
    .orderBy('room_id', 'asc'))
    .execute();
  return { intent, rooms };
}

async function lockRootSequence(trx, {
  userId,
  serverProfileId,
  replacementId = null
}) {
  const activeRoot = await lockE2eeRootAuthorityInTransaction(trx, {
    userId,
    serverProfileId,
    allowMissing: true
  });
  const pendingReplacementRoot = replacementId === null
    ? null
    : await lockForUpdate(trx
      .selectFrom('e2ee_user_identity_roots')
      .selectAll()
      .where('user_id', '=', userId)
      .where('server_profile_id', '=', serverProfileId)
      .where('replacement_id', '=', replacementId)
      .where('root_state', '=', 'replacement_pending'))
      .executeTakeFirst();
  return { activeRoot, pendingReplacementRoot };
}

async function lockDeviceRequestSequence(trx, {
  userId,
  serverProfileId,
  candidateDeviceId = null
}) {
  let deviceQuery = trx
    .selectFrom('e2ee_devices')
    .selectAll()
    .orderBy('device_id', 'asc');
  deviceQuery = candidateDeviceId === null
    ? deviceQuery.where('user_id', '=', userId)
    : deviceQuery.where((eb) => eb.or([
      eb('user_id', '=', userId),
      eb('device_id', '=', candidateDeviceId)
    ]));
  const devices = await lockForUpdate(deviceQuery).execute();
  const requests = await lockForUpdate(trx
    .selectFrom('e2ee_device_link_requests')
    .selectAll()
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .orderBy('request_id', 'asc'))
    .execute();
  return { devices, requests };
}

async function lockRootDeviceRequestSequence(trx, options) {
  const rootSequence = await lockRootSequence(trx, options);
  const deviceSequence = await lockDeviceRequestSequence(trx, options);
  return { ...rootSequence, ...deviceSequence };
}

async function insertIdentityRoot(trx, {
  userId,
  serverProfileId,
  rootPublicKey,
  generation,
  activatedByDeviceId,
  isActive = true,
  rootState = 'active',
  replacementId = null
}) {
  return await trx
    .insertInto('e2ee_user_identity_roots')
    .values({
      user_id: userId,
      server_profile_id: serverProfileId,
      root_public_key: rootPublicKey,
      generation,
      is_active: isActive,
      activated_by_device_id: activatedByDeviceId,
      root_state: rootState,
      replacement_id: replacementId
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

async function insertIdentityReplacementAudit(trx, { replacementId, roomId = null, eventType, evidence }) {
  await trx
    .insertInto('e2ee_identity_replacement_audit_events')
    .values({
      audit_id: crypto.randomUUID(),
      replacement_id: replacementId,
      room_id: roomId,
      event_type: eventType,
      evidence_json: toJsonValueColumn(evidence)
    })
    .execute();
}

async function discardInactiveReplacementRoot(trx, { replacementId, userId, serverProfileId }) {
  await trx
    .deleteFrom('e2ee_user_identity_roots')
    .where('replacement_id', '=', replacementId)
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('is_active', '=', false)
    .where('root_state', '=', 'replacement_pending')
    .execute();
}

async function markIdentityReplacementAbandoned(trx, {
  replacementId,
  replacementDeviceId,
  userId,
  serverProfileId,
  origin
}) {
  await recordDeviceTrustEpochChange(trx, {
    userId,
    deviceId: String(replacementDeviceId),
    requestedTrustState: 'revoked',
    expectedTrustStates: [E2EE_DEVICE_TRUST_STATE.REPLACEMENT_PENDING],
    operationId: replacementId,
    reason: 'identity-replacement-abandoned'
  });
  const now = new Date();
  await trx
    .updateTable('e2ee_identity_replacement_intents')
    .set({ status: 'abandoned', abandoned_at: now, updated_at: now })
    .where('replacement_id', '=', replacementId)
    .where('status', '=', 'pending')
    .execute();
  await discardInactiveReplacementRoot(trx, { replacementId, userId, serverProfileId });
  await trx
    .updateTable('e2ee_identity_replacement_rooms')
    .set({ state: 'expired', expired_at: now, updated_at: now })
    .where('replacement_id', '=', replacementId)
    .where('state', '!=', 'complete')
    .execute();
  await insertIdentityReplacementAudit(trx, {
    replacementId,
    eventType: 'abandon',
    evidence: { replacementDeviceId: String(replacementDeviceId), origin }
  });
}

async function createIdentityReplacementRoomTransition(trx, {
  replacementId,
  userId,
  serverProfileId,
  replacementDeviceId,
  replacementRootPublicKey,
  replacementRootGeneration,
  previousRoot,
  oldTrustedDeviceIds,
  activeMemberRows,
  origin,
  accountReauthTokenId,
  accountReauthConsumedAt = new Date()
}) {
  const roomMemberDeviceIds = activeMemberRows.map((row) => String(row.device_id));
  const oldDeviceIds = Array.from(new Set([...oldTrustedDeviceIds, ...roomMemberDeviceIds])).sort();
  const roomsById = new Map();
  for (const row of activeMemberRows) {
    const roomId = String(row.room_id);
    if (!roomsById.has(roomId)) {
      roomsById.set(roomId, {
        roomId,
        mlsGroupId: row.mls_group_id,
        oldDeviceIds: [],
        oldLeafIndexes: []
      });
    }
    const room = roomsById.get(roomId);
    room.oldDeviceIds.push(String(row.device_id));
    room.oldLeafIndexes.push(Number(row.leaf_index));
  }
  const affectedRoomIds = Array.from(roomsById.keys()).sort();
  const now = new Date();
  const intent = await trx
    .insertInto('e2ee_identity_replacement_intents')
    .values({
      replacement_id: replacementId,
      user_id: userId,
      server_profile_id: serverProfileId,
      replacement_device_id: replacementDeviceId,
      status: 'pending',
      previous_root_public_key: previousRoot ? String(previousRoot.root_public_key) : null,
      previous_root_generation: previousRoot ? Number(previousRoot.generation) : null,
      replacement_root_public_key: replacementRootPublicKey,
      replacement_root_generation: replacementRootGeneration,
      old_device_ids_json: toJsonValueColumn(oldDeviceIds),
      affected_room_ids_json: toJsonValueColumn(affectedRoomIds),
      account_reauth_token_id: accountReauthTokenId,
      account_reauth_consumed_at: accountReauthConsumedAt,
      updated_at: now
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  for (const room of Array.from(roomsById.values()).sort((left, right) => left.roomId.localeCompare(right.roomId))) {
    await trx
      .insertInto('e2ee_identity_replacement_rooms')
      .values({
        replacement_id: replacementId,
        room_id: room.roomId,
        mls_group_id: room.mlsGroupId,
        replacement_device_id: replacementDeviceId,
        state: 'pending_join',
        old_device_ids_json: toJsonValueColumn(room.oldDeviceIds.sort()),
        old_leaf_indexes_json: toJsonValueColumn(room.oldLeafIndexes.sort((left, right) => left - right)),
        updated_at: now
      })
      .execute();
  }
  await insertIdentityReplacementAudit(trx, {
    replacementId,
    eventType: 'begin',
    evidence: {
      replacementDeviceId: String(replacementDeviceId),
      oldDeviceCount: oldDeviceIds.length,
      affectedRoomCount: affectedRoomIds.length,
      replacementRootGeneration,
      origin
    }
  });
  return intent;
}

function affectedRoomIdsFromIntent(intent) {
  const ids = fromJsonValueColumn(intent.affected_room_ids_json, 'identity replacement affected_room_ids_json');
  if (!Array.isArray(ids)) {
    throw new Error('identity replacement affected room ids are invalid');
  }
  return ids.map(String).sort();
}

function requireUntrustDeviceIds(value) {
  if (!Array.isArray(value)) throw new Error('untrustDeviceIds must be an array');
  const ids = value.map((id) => requireUuid(id, 'untrustDeviceIds[]'));
  if (JSON.stringify(ids) !== JSON.stringify([...new Set(ids)].sort())) throw new Error('untrustDeviceIds must be sorted and unique');
  return ids;
}

function requireConfirmedUntrustSet(confirmed, current) {
  if (JSON.stringify(confirmed) !== JSON.stringify(current)) {
    throw createCodedError('E2EE_REPLACEMENT_UNTRUST_SET_CHANGED', 'Your devices changed. Review the list and confirm again.');
  }
}

export async function readPendingIdentityReplacementInTransaction(trx, { userId, serverProfileId }) {
  const intent = await discoverPendingIdentityReplacementIntent(trx, { userId, serverProfileId });
  if (!intent) return null;
  const device = await trx.selectFrom('e2ee_devices').selectAll().where('device_id', '=', intent.replacement_device_id).executeTakeFirstOrThrow();
  const replacement = mapIdentityReplacementIntent(intent);
  const rooms = await trx.selectFrom('e2ee_identity_replacement_rooms').selectAll()
    .where('replacement_id', '=', intent.replacement_id).orderBy('room_id').execute();
  return { serverProfileId, replacement, rooms: rooms.map(mapIdentityReplacementRoom),
    device: mapDeviceRow({ ...device, active_root_public_key: intent.replacement_root_public_key,
      user_identity_generation: intent.replacement_root_generation }), previousUserIdentityRoot: replacement.previousUserIdentityRoot };
}

export async function beginIdentityReplacement({ userId, serverProfileId, device, accountReauthToken, untrustDeviceIds, takeoverReplacementId }) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedAccountReauthToken = requireString(accountReauthToken, 'accountReauthToken');

  const takeoverId = takeoverReplacementId === null ? null : requireUuid(takeoverReplacementId, 'takeoverReplacementId');
  const confirmedUntrustIds = requireUntrustDeviceIds(untrustDeviceIds);
  const result = await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    await lockIdentityCeremonyInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const normalizedDevice = await normalizeDevicePayloadInTransaction(trx, device, {
      serverProfileId: normalizedServerProfileId,
      userId: normalizedUserId
    });
    const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [normalizedUserId] });
    await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'authority_mutation' });
    const consumed = await consumeAccountReauthTokenInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      purpose: REPLACE_E2EE_IDENTITY_PURPOSE,
      accountReauthToken: normalizedAccountReauthToken
    });
    const discoveredIntent = await discoverPendingIdentityReplacementIntent(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const activeRoomIds = await discoverActiveMembershipRoomIds(trx, { userId: normalizedUserId });
    const intentRoomIds = discoveredIntent ? affectedRoomIdsFromIntent(discoveredIntent) : [];
    const lockedRoomIds = await lockRoomConversationsInOrder(trx, [...activeRoomIds, ...intentRoomIds]);
    const lockedExisting = discoveredIntent
      ? await lockIntentAndRoomRowsInOrder(trx, {
        replacementId: String(discoveredIntent.replacement_id),
        userId: normalizedUserId,
        serverProfileId: normalizedServerProfileId
      })
      : null;
    const liveIntent = Boolean(lockedExisting?.intent);
    const currentDevices = await trx.selectFrom('e2ee_devices').selectAll().where('user_id', '=', normalizedUserId).execute();
    const previousUntrustIds = liveIntent
      ? fromJsonValueColumn(lockedExisting.intent.old_device_ids_json, 'pending untrust set').map(String) : [];
    const combinedUntrustIds = [...new Set([...previousUntrustIds, ...currentDevices
      .filter(row => row.trust_state === E2EE_DEVICE_TRUST_STATE.TRUSTED).map(row => String(row.device_id))])].sort();
    if (liveIntent && String(lockedExisting.intent.replacement_device_id) !== normalizedDevice.deviceId && takeoverId !== String(lockedExisting.intent.replacement_id)) {
      const other = currentDevices.find(row => String(row.device_id) === String(lockedExisting.intent.replacement_device_id));
      throw createCodedError('E2EE_IDENTITY_CEREMONY_PENDING', `A rotation started on ${other.device_label} is pending. Cancel the rotation started on ${other.device_label} and start a new one to take over.`);
    }
    requireConfirmedUntrustSet(confirmedUntrustIds, combinedUntrustIds);
    if (takeoverId !== null && (!liveIntent || takeoverId !== String(lockedExisting.intent.replacement_id))) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'The rotation changed. Refresh and review the devices again.');
    }
    if (liveIntent && String(lockedExisting.intent.replacement_device_id) === normalizedDevice.deviceId) {
      const updatedIntent = await trx
        .updateTable('e2ee_identity_replacement_intents')
        .set({ account_reauth_token_id: consumed.tokenId, account_reauth_consumed_at: consumed.consumedAt, updated_at: new Date() })
        .where('replacement_id', '=', lockedExisting.intent.replacement_id)
        .where('status', '=', 'pending')
        .returningAll()
        .executeTakeFirstOrThrow();
      return {
        intent: updatedIntent,
        rooms: lockedExisting.rooms,
        device: await trx
          .selectFrom('e2ee_devices as device')
          .selectAll('device')
          .select([
            sql`${updatedIntent.replacement_root_public_key}`.as('active_root_public_key'),
            sql`${updatedIntent.replacement_root_generation}`.as('user_identity_generation')
          ])
          .where('device.device_id', '=', updatedIntent.replacement_device_id)
          .executeTakeFirstOrThrow(),
        previousRoot: null
      };
    }
    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
  
    const authority = await lockRootDeviceRequestSequence(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      candidateDeviceId: normalizedDevice.deviceId,
      replacementId: lockedExisting?.intent ? String(lockedExisting.intent.replacement_id) : null
    });
    if (lockedExisting?.intent) {
      await markIdentityReplacementAbandoned(trx, {
        replacementId: String(lockedExisting.intent.replacement_id),
        replacementDeviceId: String(lockedExisting.intent.replacement_device_id),
        userId: normalizedUserId,
        serverProfileId: normalizedServerProfileId,
        origin: 'user-takeover'
      });
    }
    if (authority.devices.some((row) => String(row.device_id) === normalizedDevice.deviceId)) {
      throw new Error('replacement device is already registered');
    }
    const oldTrustedDeviceIds = combinedUntrustIds;
    requireConfirmedUntrustSet(confirmedUntrustIds, oldTrustedDeviceIds);
    const nextGeneration = authority.activeRoot ? Number(authority.activeRoot.generation) + 1 : 1;
    if (normalizedDevice.credential.userIdentityGeneration !== nextGeneration) {
      throw new Error('replacement device credential userIdentityGeneration does not match the next identity generation');
    }
    const activeMemberRows = await loadActiveMembershipRows(trx, {
      userId: normalizedUserId,
      lockedRoomIds
    });
    const insertedDevice = await trx
      .insertInto('e2ee_devices')
      .values({
        device_id: normalizedDevice.deviceId,
        user_id: normalizedUserId,
        device_label: normalizedDevice.deviceLabel,
        identity_public_key: normalizedDevice.identityPublicKeyBytes,
        hpke_public_key: normalizedDevice.hpkePublicKeyBytes,
        public_credential: normalizedDevice.publicCredentialBytes,
        device_fingerprint: normalizedDevice.deviceFingerprint,
        trust_state: E2EE_DEVICE_TRUST_STATE.REPLACEMENT_PENDING,
        linked_by_device_id: null,
        linked_at: null,
        last_seen_at: new Date()
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const replacementId = crypto.randomUUID();
    await insertIdentityRoot(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      rootPublicKey: normalizedDevice.credential.userIdentityPublicKey,
      generation: nextGeneration,
      activatedByDeviceId: normalizedDevice.deviceId,
      isActive: false,
      rootState: 'replacement_pending',
      replacementId
    });
    const intent = await createIdentityReplacementRoomTransition(trx, {
      replacementId,
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      replacementDeviceId: normalizedDevice.deviceId,
      replacementRootPublicKey: normalizedDevice.credential.userIdentityPublicKey,
      replacementRootGeneration: nextGeneration,
      previousRoot: authority.activeRoot,
      oldTrustedDeviceIds,
      activeMemberRows,
      origin: 'identity-replacement',
      accountReauthTokenId: consumed.tokenId,
      accountReauthConsumedAt: consumed.consumedAt
    });
    return {
      device: {
        ...insertedDevice,
        active_root_public_key: normalizedDevice.credential.userIdentityPublicKey,
        user_identity_generation: nextGeneration
      },
      intent,
      rooms: await trx
        .selectFrom('e2ee_identity_replacement_rooms')
        .selectAll()
        .where('replacement_id', '=', replacementId)
        .orderBy('room_id', 'asc')
        .execute(),
      previousRoot: authority.activeRoot
    };
  });

  return {
    serverProfileId: normalizedServerProfileId,
    replacement: mapIdentityReplacementIntent(result.intent),
    rooms: result.rooms.map(mapIdentityReplacementRoom),
    device: mapDeviceRow(result.device),
    previousUserIdentityRoot: activeRootResponse(result.previousRoot)
  };
}

export async function completeIdentityReplacement({ userId, serverProfileId, replacementId, deviceId, signedCertificate }) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedReplacementId = requireUuid(replacementId, 'replacementId');
  const normalizedDeviceId = requireUuid(deviceId, 'deviceId');

  const completed = await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    await lockIdentityCeremonyInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const discovered = await trx
      .selectFrom('e2ee_identity_replacement_intents')
      .selectAll()
      .where('replacement_id', '=', normalizedReplacementId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (!discovered) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'pending identity replacement was not found');
    }
    await lockRoomConversationsInOrder(trx, affectedRoomIdsFromIntent(discovered));
    const locked = await lockIntentAndRoomRowsInOrder(trx, {
      replacementId: normalizedReplacementId,
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const intent = locked.intent;
    if (!intent || String(intent.status) !== 'pending') {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'pending identity replacement was not found');
    }
    if (String(intent.replacement_device_id) !== normalizedDeviceId) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_DEVICE_MISMATCH', 'replacement device does not match the pending intent');
    }
    const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [normalizedUserId] });
    const oldDeviceIds = fromJsonValueColumn(intent.old_device_ids_json, 'identity replacement old devices').map(String).sort();
    await captureRoomSecurityMutationInTransaction(trx, { roomIds });
    await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'security_cutoff' });
    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
    const incompleteRooms = locked.rooms.filter((row) => String(row.state) !== 'complete');
    if (incompleteRooms.length > 0) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_INCOMPLETE', 'all replacement rooms must complete before activation');
    }
    const rootAuthority = await lockRootSequence(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      replacementId: normalizedReplacementId
    });
    const deviceAuthority = await lockDeviceRequestSequence(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const authority = { ...rootAuthority, ...deviceAuthority };
    const unexpectedTrusted = authority.devices.filter((row) => row.trust_state === E2EE_DEVICE_TRUST_STATE.TRUSTED && !oldDeviceIds.includes(String(row.device_id)));
    if (unexpectedTrusted.length > 0) throw createCodedError('E2EE_REPLACEMENT_UNTRUST_SET_CHANGED', 'Your devices changed. Review the list and confirm again.');
    if (
      intent.previous_root_public_key !== null &&
      (
        !authority.activeRoot ||
        String(authority.activeRoot.root_public_key) !== String(intent.previous_root_public_key) ||
        Number(authority.activeRoot.generation) !== Number(intent.previous_root_generation)
      )
    ) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_ROOT_MISMATCH', 'active identity root does not match the pending replacement intent');
    }
    const now = new Date();
    if (oldDeviceIds.length > 0) {
      const memberRoomRows = await trx
        .selectFrom('e2ee_room_mls_members')
        .select(['room_id'])
        .distinct()
        .where('device_id', 'in', oldDeviceIds)
        .where('member_state', '=', 'active')
        .execute();
      const retainedRoomIds = new Set(
        (await excludeUnreadableRooms(trx, { userId: normalizedUserId, rows: memberRoomRows }))
          .map((row) => String(row.room_id))
      );
      const departedRoomIds = Array.from(new Set(memberRoomRows.map((row) => String(row.room_id))))
        .filter((roomId) => !retainedRoomIds.has(roomId));
      await assertConversationMlsAuthorityChangeAllowed({
        queryDb: trx,
        scope: 'device',
        deviceIds: oldDeviceIds,
        excludeRoomIds: departedRoomIds,
        surface: 'e2eeIdentityReplacementDb.completeIdentityReplacement'
      });
      for (const oldDeviceId of oldDeviceIds) {
        await recordDeviceTrustEpochChange(trx, {
          userId: normalizedUserId,
          deviceId: oldDeviceId,
          requestedTrustState: 'revoked',
          expectedTrustStates: [E2EE_DEVICE_TRUST_STATE.TRUSTED],
          operationId: normalizedReplacementId,
          reason: 'identity-replaced'
        });
      }
      await trx
        .deleteFrom('e2ee_device_mailbox')
        .where('user_id', '=', normalizedUserId)
        .where('device_id', 'in', oldDeviceIds)
        .execute();
      await settleHistoryTransfersForUntrustedDevicesInTransaction(trx, { deviceIds: oldDeviceIds });
    }
    await trx
      .updateTable('e2ee_device_link_requests')
      .set({ status: LINK_REQUEST_STATUS.REJECTED, decided_at: now })
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .where('status', '=', LINK_REQUEST_STATUS.PENDING)
      .execute();
    let rootUpdatedCount = 0;
    if (authority.pendingReplacementRoot) {
      const previousRootBeforeReplacement = authority.activeRoot;
      await trx
        .updateTable('e2ee_user_identity_roots')
        .set({ is_active: false, root_state: 'retired' })
        .where('user_id', '=', normalizedUserId)
        .where('server_profile_id', '=', normalizedServerProfileId)
        .where('is_active', '=', true)
        .execute();
      const rootUpdate = await trx
        .updateTable('e2ee_user_identity_roots')
        .set({ is_active: true, root_state: 'active', activated_at: now })
        .where('user_id', '=', normalizedUserId)
        .where('server_profile_id', '=', normalizedServerProfileId)
        .where('replacement_id', '=', normalizedReplacementId)
        .where('root_state', '=', 'replacement_pending')
        .executeTakeFirst();
      rootUpdatedCount = Number(rootUpdate.numUpdatedRows ?? 0);
      if (previousRootBeforeReplacement) {
        await trx
          .updateTable('e2ee_root_delegation_certificates')
          .set({
            revoked_at: now,
            revocation_json: JSON.stringify({
              revocationKind: IDENTITY_REPLACEMENT_CERT_REVOCATION_KIND,
              reason: 'identity-replaced',
              replacementId: normalizedReplacementId,
              replacedAt: now.toISOString()
            })
          })
          .where('user_id', '=', normalizedUserId)
          .where('root_generation', '=', Number(previousRootBeforeReplacement.generation))
          .where('revoked_at', 'is', null)
          .execute();
      }
    } else if (String(intent.replacement_root_public_key) !== String(intent.previous_root_public_key)) {
      throw createCodedError(
        'E2EE_IDENTITY_REPLACEMENT_ROOT_MISMATCH',
        'rotated replacement identity root is missing its replacement_pending row'
      );
    }
    const replacementDeviceChange = await recordDeviceTrustEpochChange(trx, {
      userId: normalizedUserId,
      deviceId: normalizedDeviceId,
      requestedTrustState: E2EE_DEVICE_TRUST_STATE.TRUSTED,
      expectedTrustStates: [E2EE_DEVICE_TRUST_STATE.REPLACEMENT_PENDING],
      operationId: normalizedReplacementId,
      reason: 'identity-replacement-completed'
    });
    await trx
      .updateTable('e2ee_identity_replacement_intents')
      .set({ status: 'completed', completed_at: now, updated_at: now })
      .where('replacement_id', '=', normalizedReplacementId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    const recovery = await trx
      .selectFrom('e2ee_recovery_recovered_devices')
      .select(['recovery_id', 'record_id'])
      .where('replacement_device_id', '=', normalizedDeviceId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .executeTakeFirst();
    if (recovery && oldDeviceIds.length > 0) {
      for (const revokedDeviceId of oldDeviceIds) {
        await trx
          .insertInto('e2ee_recovery_recovered_device_revocations')
          .values({ recovery_id: recovery.recovery_id, revoked_device_id: revokedDeviceId })
          .execute();
        await trx
          .insertInto('e2ee_recovery_security_notices')
          .values({
            user_id: normalizedUserId,
            server_profile_id: normalizedServerProfileId,
            record_id: recovery.record_id,
            notice_kind: 'old_device_revocation',
            visible_notice: 'An old device was revoked after recovery.',
            encrypted_notice_ref: `old-device-revocation:${revokedDeviceId}`
          })
          .execute();
      }
    }
    await insertIdentityReplacementAudit(trx, {
      replacementId: normalizedReplacementId,
      eventType: 'complete',
      evidence: {
        replacementDeviceId: normalizedDeviceId,
        revokedDeviceCount: oldDeviceIds.length,
        roomCount: locked.rooms.length,
        rootUpdated: authority.pendingReplacementRoot ? rootUpdatedCount === 1 : false,
        replacementDeviceUpdated: replacementDeviceChange !== null,
        recoveryOrigin: Boolean(recovery)
      }
    });
    const deviceRow = await trx
      .selectFrom('e2ee_devices as device')
      .innerJoin('e2ee_user_identity_roots as root', (join) => join
        .onRef('root.user_id', '=', 'device.user_id')
        .on('root.server_profile_id', '=', normalizedServerProfileId)
        .on('root.is_active', '=', true))
      .selectAll('device')
      .select([
        'root.root_public_key as active_root_public_key',
        'root.generation as user_identity_generation'
      ])
      .where('device.device_id', '=', normalizedDeviceId)
      .executeTakeFirstOrThrow();
    const activeRoot = await trx
      .selectFrom('e2ee_user_identity_roots')
      .selectAll()
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .where('is_active', '=', true)
      .executeTakeFirst();
    const storedCertificate = await insertDelegationCertificateInTransaction(trx, {
      userId: normalizedUserId,
      expectedRootPublicKey: String(activeRoot.root_public_key),
      rootGeneration: Number(activeRoot.generation),
      signedCertificate,
      certificateChain: []
    });
    if (storedCertificate.subjectDeviceId !== normalizedDeviceId) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_DEVICE_MISMATCH', 'root delegation certificate subject does not match the replacement device');
    }
    return {
      rooms: locked.rooms,
      oldDeviceIds,
      deviceRow,
      previousRoot: authority.activeRoot,
      activeRoot
    };
  });

  return {
    serverProfileId: normalizedServerProfileId,
    replacementId: normalizedReplacementId,
    device: mapDeviceRow(completed.deviceRow),
    revokedDeviceIds: completed.oldDeviceIds,
    affectedRoomIds: completed.rooms.map((row) => String(row.room_id)).sort(),
    previousUserIdentityRoot: activeRootResponse(completed.previousRoot),
    activeUserIdentityRoot: activeRootResponse(completed.activeRoot)
  };
}

export async function abandonIdentityReplacement({ userId, serverProfileId, replacementId, deviceId }) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedReplacementId = requireUuid(replacementId, 'replacementId');
  const normalizedDeviceId = requireUuid(deviceId, 'deviceId');

  await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    await lockIdentityCeremonyInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const discovered = await trx
      .selectFrom('e2ee_identity_replacement_intents')
      .selectAll()
      .where('replacement_id', '=', normalizedReplacementId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (!discovered) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'pending identity replacement was not found');
    }
    await lockRoomConversationsInOrder(trx, affectedRoomIdsFromIntent(discovered));
    const locked = await lockIntentAndRoomRowsInOrder(trx, {
      replacementId: normalizedReplacementId,
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const intent = locked.intent;
    if (
      !intent ||
      String(intent.status) !== 'pending' ||
      String(intent.replacement_device_id) !== normalizedDeviceId
    ) {
      throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'pending identity replacement was not found');
    }
    const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [normalizedUserId] });
    await captureRoomSecurityMutationInTransaction(trx, { roomIds });
    await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'security_cutoff' });
    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
    await lockRootDeviceRequestSequence(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      replacementId: normalizedReplacementId
    });
    const releaseAt = new Date();
    if (intent.account_reauth_token_id !== null) {
      await trx
        .updateTable('e2ee_account_reauth_tokens')
        .set({ consumed_at: null })
        .where('token_id', '=', intent.account_reauth_token_id)
        .where('user_id', '=', normalizedUserId)
        .where('server_profile_id', '=', normalizedServerProfileId)
        .where('purpose', '=', REPLACE_E2EE_IDENTITY_PURPOSE)
        .where('consumed_at', '=', intent.account_reauth_consumed_at)
        .where('expires_at', '>', releaseAt)
        .execute();
    }
    await markIdentityReplacementAbandoned(trx, {
      replacementId: normalizedReplacementId,
      replacementDeviceId: normalizedDeviceId,
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      origin: 'user-request'
    });
  });

  return {
    serverProfileId: normalizedServerProfileId,
    replacementId: normalizedReplacementId,
    deviceId: normalizedDeviceId,
    status: 'abandoned'
  };
}

function validateRecoveredDeviceRequest(data) {
  assertExactObject(data, REGISTER_RECOVERED_DEVICE_FIELDS, 'e2eeRegisterRecoveredDevice data');
  assertPlainObject(data.device, 'device');
  const serverProfileId = requireString(data.serverProfileId, 'serverProfileId');
  if (data.protocol !== E2EE_PROTOCOL) {
    throw new Error('protocol is not supported');
  }
  if (data.ciphersuite !== E2EE_CIPHERSUITE) {
    throw new Error('ciphersuite is not supported');
  }
  if (data.mlsProtocolVersion !== E2EE_MLS_PROTOCOL_VERSION) {
    throw new Error('mlsProtocolVersion is not supported');
  }
  return {
    serverProfileId,
    recoveryRecordId: requireUuid(data.recordId, 'recordId'),
    recoveryGeneration: requireSafeInteger(data.recoveryGeneration, 'recoveryGeneration', { min: 1 }),
    // the single-use token minted by the accepted OPAQUE recovery login.
    untrustDeviceIds: requireUntrustDeviceIds(data.untrustDeviceIds),
    recoveryLoginToken: requireString(data.recoveryLoginToken, 'recoveryLoginToken')
  };
}

async function readRecoveredDeviceRegistrationInTransaction(trx, { userId, request, device }) {
  const recovered = await trx.selectFrom('e2ee_recovery_recovered_devices').selectAll()
    .where('user_id', '=', userId).where('server_profile_id', '=', request.serverProfileId)
    .where('replacement_device_id', '=', device.deviceId).executeTakeFirst();
  if (!recovered) return null;
  const row = await trx.selectFrom('e2ee_devices').selectAll().where('device_id', '=', device.deviceId).executeTakeFirstOrThrow();
  const sameDevice = Buffer.from(row.public_credential).equals(Buffer.from(device.publicCredentialBytes))
    && Buffer.from(row.identity_public_key).equals(Buffer.from(device.identityPublicKeyBytes))
    && Buffer.from(row.hpke_public_key).equals(Buffer.from(device.hpkePublicKeyBytes));
  if (String(recovered.record_id) !== request.recoveryRecordId || Number(recovered.recovery_generation) !== request.recoveryGeneration || !sameDevice) {
    throw createCodedError('E2EE_RECOVERY_REGISTRATION_CONFLICT', 'This device already restored a different recovery. Start recovery again on this device.');
  }
  if (row.trust_state === E2EE_DEVICE_TRUST_STATE.REVOKED) {
    throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'This restore was replaced. Start recovery again.');
  }
  const intent = await trx.selectFrom('e2ee_identity_replacement_intents').selectAll()
    .where('replacement_device_id', '=', device.deviceId).executeTakeFirst() ?? null;
  const credential = device.credential;
  const previousRoot = await trx.selectFrom('e2ee_user_identity_roots').selectAll()
    .where('user_id', '=', userId).where('server_profile_id', '=', request.serverProfileId)
    .where('generation', '=', intent === null ? credential.userIdentityGeneration : Number(intent.previous_root_generation))
    .executeTakeFirst() ?? null;
  return {
    device: { ...row, active_root_public_key: credential.userIdentityPublicKey, user_identity_generation: credential.userIdentityGeneration },
    recoveryId: String(recovered.recovery_id),
    identityKeyMode: recovered.identity_key_mode === 'preserve_user_key' ? 'preserve' : 'rotate',
    plannedRevocationDeviceIds: intent === null ? [] : fromJsonValueColumn(intent.old_device_ids_json, 'identity replacement old_device_ids_json').map(String).sort(),
    intent,
    rooms: intent === null ? [] : await trx.selectFrom('e2ee_identity_replacement_rooms').selectAll()
      .where('replacement_id', '=', intent.replacement_id).orderBy('room_id', 'asc').execute(),
    previousRoot
  };
}

export async function registerRecoveredDevice({ userId, data }) {
  assertRecoveryPersistenceReady();
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const request = validateRecoveredDeviceRequest(data);

  const result = await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, request.serverProfileId);
    await lockIdentityCeremonyInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId
    });
    await lockRecoveryOpaqueAdmission(trx, {
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId
    });
    const normalizedDevice = await normalizeDevicePayloadInTransaction(trx, data.device, {
      serverProfileId: request.serverProfileId,
      userId: normalizedUserId
    });
    const replay = await readRecoveredDeviceRegistrationInTransaction(trx, { userId: normalizedUserId, request, device: normalizedDevice });
    if (replay) return replay;
    await requireAttemptAllowed(trx, {
      recordId: request.recoveryRecordId,
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId
    });
    await requireRecoveryAuthGateSatisfied(trx, {
      recordId: request.recoveryRecordId,
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId,
      recoveryLoginToken: request.recoveryLoginToken
    });
    const { thresholdRequestId } = await requireRecoveryProviderCheckSatisfied(trx, {
      recordId: request.recoveryRecordId,
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId
    });
    const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [normalizedUserId] });
    await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'security_cutoff' });
    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
        await consumeRecoveryLoginTokenInTransaction(trx, {
      recordId: request.recoveryRecordId,
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId,
      recoveryLoginToken: request.recoveryLoginToken
    });
    const recoveryRecord = await lockForUpdate(trx
      .selectFrom('e2ee_recovery_opaque_records')
      .select([
        'record_id',
        'identity_key_mode',
        'rotation_access_behavior',
        'failure_policy',
        'state'
      ])
      .where('record_id', '=', request.recoveryRecordId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', request.serverProfileId))
      .executeTakeFirst();
    if (!recoveryRecord || recoveryRecord.state !== 'active') {
      throw new Error('active recovery record was not found');
    }
    const backup = await lockForUpdate(trx
      .selectFrom('e2ee_recovery_backups')
      .select(['backup_id', 'recovery_generation'])
      .where('record_id', '=', request.recoveryRecordId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', request.serverProfileId)
      .where('recovery_generation', '=', request.recoveryGeneration)
      .where('retention_state', '=', 'latest'))
      .executeTakeFirst();
    if (!backup) {
      throw new Error('latest recovery backup generation was not found');
    }
    const staleDiscovery = await discoverPendingIdentityReplacementIntent(trx, {
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId
    });
    const activeRoomIds = await discoverActiveMembershipRoomIds(trx, { userId: normalizedUserId });
    const staleRoomIds = staleDiscovery ? affectedRoomIdsFromIntent(staleDiscovery) : [];
    const lockedRoomIds = await lockRoomConversationsInOrder(trx, [...activeRoomIds, ...staleRoomIds]);
    const staleLocked = staleDiscovery
      ? await lockIntentAndRoomRowsInOrder(trx, {
        replacementId: String(staleDiscovery.replacement_id),
        userId: normalizedUserId,
        serverProfileId: request.serverProfileId
      })
      : null;
    const authority = await lockRootDeviceRequestSequence(trx, {
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId,
      candidateDeviceId: normalizedDevice.deviceId,
      replacementId: staleLocked?.intent ? String(staleLocked.intent.replacement_id) : null
    });
    if (authority.devices.some((row) => String(row.device_id) === normalizedDevice.deviceId)) {
      throw new Error('recovered device is already registered');
    }
    if (staleLocked?.intent) {
      const owner = authority.devices.find(row => String(row.device_id) === String(staleLocked.intent.replacement_device_id));
      throw createCodedError('E2EE_IDENTITY_CEREMONY_PENDING', `A rotation started on ${owner.device_label} is pending. Cancel the rotation started on ${owner.device_label} and start a new one to take over.`);
    }
    const previousActiveRoot = authority.activeRoot;
    const oldTrustedDeviceIds = authority.devices
      .filter((row) => String(row.user_id) === normalizedUserId && String(row.trust_state) === E2EE_DEVICE_TRUST_STATE.TRUSTED)
      .map((row) => String(row.device_id))
      .sort();
    const identityKeyMode = recoveryRecord.identity_key_mode === 'preserve_user_key' ? 'preserve' : 'rotate';
    requireConfirmedUntrustSet(request.untrustDeviceIds, identityKeyMode === 'preserve' ? [] : oldTrustedDeviceIds);
    if (recoveryRecord.identity_key_mode === 'preserve_user_key') {
      if (normalizedDevice.credential.issuerCertificateChain.length !== 0) {
        throw new Error('preserve-user-key recovered device credential must be directly root-signed');
      }
      requireDeviceMatchesActiveRoot(previousActiveRoot, {
        deviceRootPublicKey: normalizedDevice.credential.userIdentityPublicKey,
        deviceRootGeneration: normalizedDevice.credential.userIdentityGeneration,
        reason: 'recovered device credential must preserve the active user identity root'
      });
    } else if (recoveryRecord.identity_key_mode === 'rotate_user_key') {
      const expectedGeneration = previousActiveRoot ? Number(previousActiveRoot.generation) + 1 : 1;
      if (normalizedDevice.credential.userIdentityGeneration !== expectedGeneration) {
        throw new Error('recovered device credential must advance the active user identity root generation');
      }
      if (previousActiveRoot && String(previousActiveRoot.root_public_key) === normalizedDevice.credential.userIdentityPublicKey) {
        throw new Error('recovered device credential must rotate the user identity root key');
      }
    } else {
      throw new Error('recovery identity_key_mode is not supported for recovered device registration');
    }
    const activeMemberRows = await loadActiveMembershipRows(trx, {
      userId: normalizedUserId,
      lockedRoomIds
    });
    await trx
      .insertInto('e2ee_devices')
      .values({
        device_id: normalizedDevice.deviceId,
        user_id: normalizedUserId,
        device_label: normalizedDevice.deviceLabel,
        identity_public_key: normalizedDevice.identityPublicKeyBytes,
        hpke_public_key: normalizedDevice.hpkePublicKeyBytes,
        public_credential: normalizedDevice.publicCredentialBytes,
        device_fingerprint: normalizedDevice.deviceFingerprint,
        trust_state: identityKeyMode === 'preserve' ? E2EE_DEVICE_TRUST_STATE.TRUSTED : E2EE_DEVICE_TRUST_STATE.REPLACEMENT_PENDING,
        linked_by_device_id: null,
        linked_at: null,
        last_seen_at: new Date()
      })
      .executeTakeFirstOrThrow();
    if (identityKeyMode === 'preserve') {
      await insertDelegationCertificateInTransaction(trx, { userId: normalizedUserId,
        expectedRootPublicKey: normalizedDevice.credential.userIdentityPublicKey, rootGeneration: normalizedDevice.credential.userIdentityGeneration,
        signedCertificate: data.rootDelegationCertificate, certificateChain: [] });
    }
    const replacementId = identityKeyMode === 'preserve' ? null : crypto.randomUUID();
    if (recoveryRecord.identity_key_mode === 'rotate_user_key') {
      await insertIdentityRoot(trx, {
        userId: normalizedUserId,
        serverProfileId: request.serverProfileId,
        rootPublicKey: normalizedDevice.credential.userIdentityPublicKey,
        generation: normalizedDevice.credential.userIdentityGeneration,
        activatedByDeviceId: normalizedDevice.deviceId,
        isActive: false,
        rootState: 'replacement_pending',
        replacementId
      });
    }
    const intent = identityKeyMode === 'preserve' ? null : await createIdentityReplacementRoomTransition(trx, {
      replacementId,
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId,
      replacementDeviceId: normalizedDevice.deviceId,
      replacementRootPublicKey: normalizedDevice.credential.userIdentityPublicKey,
      replacementRootGeneration: normalizedDevice.credential.userIdentityGeneration,
      previousRoot: previousActiveRoot,
      oldTrustedDeviceIds,
      activeMemberRows,
      origin: 'lost-all-recovery',
      accountReauthTokenId: null
    });
    const plannedRevocationDeviceIds = identityKeyMode === 'preserve' ? [] : fromJsonValueColumn(
      intent.old_device_ids_json,
      'identity replacement old_device_ids_json'
    ).map(String).sort();
    const recovery = await trx
      .insertInto('e2ee_recovery_recovered_devices')
      .values({
        record_id: request.recoveryRecordId,
        backup_id: backup.backup_id,
        user_id: normalizedUserId,
        server_profile_id: request.serverProfileId,
        recovery_generation: request.recoveryGeneration,
        replacement_device_id: normalizedDevice.deviceId,
        identity_key_mode: recoveryRecord.identity_key_mode,
        rotation_access_behavior: recoveryRecord.rotation_access_behavior,
        revoked_device_count: plannedRevocationDeviceIds.length,
        history_restore_state: 'owed'
      })
      .returning(['recovery_id'])
      .executeTakeFirstOrThrow();
    await abandonRecoveryKeyReplacements(trx, {
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId,
      reason: 'restored-from-current-key'
    });
    await trx
      .insertInto('e2ee_recovery_attempts')
      .values({
        record_id: request.recoveryRecordId,
        user_id: normalizedUserId,
        server_profile_id: request.serverProfileId,
        attempt_kind: 'replacement_device',
        result: 'success',
        failure_policy: recoveryRecord.failure_policy,
        failure_count: 0
      })
      .execute();
    if (thresholdRequestId !== null) {
      const consumedThresholdRequestId = await consumeThresholdRecoveryApprovalInTransaction(trx, {
        requestId: thresholdRequestId,
        recordId: request.recoveryRecordId,
        userId: normalizedUserId,
        serverProfileId: request.serverProfileId,
        recoveryGeneration: request.recoveryGeneration
      });
      if (consumedThresholdRequestId === null) {
        throw createCodedError(
          'E2EE_RECOVERY_THRESHOLD_APPROVAL_LOST',
          'recovered-device registration lost threshold recovery approval mid-transaction'
        );
      }
    }
    await insertRecoverySecurityNotice(trx, {
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId,
      recordId: request.recoveryRecordId,
      noticeKind: 'restore',
      visibleNotice: 'Recovery restore completed on a replacement device.',
      encryptedNoticeRef: `restore:${recovery.recovery_id}`
    });
    await incrementAuditCounter(trx, {
      userId: normalizedUserId,
      serverProfileId: request.serverProfileId,
      columnName: 'successful_recovery_count'
    });
    const finalDevice = await trx
      .selectFrom('e2ee_devices')
      .selectAll()
      .where('device_id', '=', normalizedDevice.deviceId)
      .executeTakeFirstOrThrow();
    const finalIntent = identityKeyMode === 'preserve' ? null : await trx
      .selectFrom('e2ee_identity_replacement_intents')
      .selectAll()
      .where('replacement_id', '=', replacementId)
      .executeTakeFirstOrThrow();
    const finalRooms = identityKeyMode === 'preserve' ? [] : await trx
      .selectFrom('e2ee_identity_replacement_rooms')
      .selectAll()
      .where('replacement_id', '=', replacementId)
      .orderBy('room_id', 'asc')
      .execute();
    const finalRecovery = await trx
      .selectFrom('e2ee_recovery_recovered_devices')
      .select(['recovery_id'])
      .where('replacement_device_id', '=', normalizedDevice.deviceId)
      .executeTakeFirstOrThrow();
    return {
      device: {
        ...finalDevice,
        active_root_public_key: normalizedDevice.credential.userIdentityPublicKey,
        user_identity_generation: normalizedDevice.credential.userIdentityGeneration
      },
      recoveryId: String(finalRecovery.recovery_id),
      identityKeyMode,
      plannedRevocationDeviceIds,
      intent: finalIntent,
      rooms: finalRooms,
      previousRoot: previousActiveRoot
    };
  });

  return {
    serverProfileId: request.serverProfileId,
    recoveryRecordId: request.recoveryRecordId,
    recoveryGeneration: request.recoveryGeneration,
    recoveryId: result.recoveryId,
    device: mapDeviceRow(result.device),
    identityKeyMode: result.identityKeyMode,
    replacementId: result.intent === null ? null : String(result.intent.replacement_id),
    revokedDeviceIds: result.plannedRevocationDeviceIds,
    affectedRoomIds: result.intent === null ? [] : affectedRoomIdsFromIntent(result.intent),
    replacement: result.intent === null ? null : mapIdentityReplacementIntent(result.intent),
    rooms: result.rooms.map(mapIdentityReplacementRoom),
    previousUserIdentityRoot: activeRootResponse(result.previousRoot)
  };
}

import { observerSnapshotWriteColumns, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { normalizeDate } from '../serverDateTime.js';
import { allRooms } from '../mediasoup/roomManager.js';
import roomsDb from '../roomsDb.js';
import { sendRoomsChangedToUsers } from '../socketMessageUtils.js';
import { broadcastE2eeEventToUser } from '../e2eeSocketEvents.js';
import { listPendingPrivateRoomAdmissionInvitesForRoom } from '../privateRoomMembershipReadService.js';
import { PENDING_PRIVATE_ROOM_INVITE_PAGE_MAX } from '../../../shared/chatDtoContract.mjs';
import { admitRoomSequenceReservation, assertRoomSequenceSlotFreeInTransaction, authorityClockInTransaction, armAuthorityExpiryAfterCommit, ROOM_SEQUENCE_RESERVATION_ABANDONED } from '../e2eeRoomAuthorityTransitions.js';

async function publishCommittedPrivateRoomBootstrap(roomId) {
  const room = await roomsDb.getRoomById(roomId);
  if (!room) throw new Error('accepted private bootstrap room is missing');
  if (!allRooms.has(room.id)) {
    allRooms.set(room.id, {
      _roomId: room.id,
      _roomName: room.name,
      _roomType: room.room_type,
      _maxParticipants: Number(room.max_participants),
      _maxFileSize: room.max_file_size,
      _isTextOnly: true,
      _peers: new Map(),
      notifyPeer: () => Promise.resolve(),
      _getJoinedPeers: () => new Map(),
      close: () => {},
      on: () => {}
    });
  }
  const members = await roomsDb.getPrivateRoomMembersForRoom(roomId);
  await sendRoomsChangedToUsers(members.map(member => member.userId), {
    reason: 'private-conversation-bootstrap-finalized', roomId
  });
}

async function publishCreatedPrivateRoomInvites({ roomId, ownerUserId }) {
  const page = await listPendingPrivateRoomAdmissionInvitesForRoom({
    actorUserId: ownerUserId,
    roomId,
    afterAuthorizedAt: null,
    afterAuthorizationId: null,
    limit: PENDING_PRIVATE_ROOM_INVITE_PAGE_MAX
  });
  for (const invite of page.invites) {
    await broadcastE2eeEventToUser({
      userId: invite.targetUserId,
      event: 'pendingPrivateRoomInviteCreated',
      data: { invite }
    });
  }
}
import { ROOM_AUTHORITY_REQUEST_FIELDS, MESSAGE_HIDE_EVENT_TYPE } from '../../../shared/e2eeDeliveryContract.mjs';
import { withPrivateRoomMembershipMutationInTransaction } from '../privateRoomMembership/mutationKernel.js';
import { finalizeReservedPrivateRoomCreation } from '../privateRoomMembership/roomReservation.js';
import { requireInitialDirectInviteAccepted, runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
import { E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT, ROOM_MLS_MEMBERSHIP_REQUIRED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { requireAnyRoomAccess, requireRoomAccess } from '../conversationAccessService.js';
import { hasPendingAccountDeletionRoomTask } from '../accountAccess.js';
import {
  E2EE_CIPHERSUITE,
  E2EE_MLS_PROTOCOL_VERSION
} from '../e2eeServerProfileDb.js';
import {
  observeRoomConversationMlsGroup,
  validateRoomConversationMlsCommit
} from '../e2eeMlsObserver.js';
import {
  db,
  isPostgres
} from '../kyselyDb.js';
import { attachRoomAdmissionAuthorizationEvidenceToEvent } from '../privateRoomMembership/roomAdmissionAuthorization.js';
import {
  getStoredReservedOwnerRoomAdmissionAuthorizationByIdForGroupCreate
} from '../privateRoomMembership/roomReservation.js';
import {
  assertExactObject,
  BASE_CONTRACT_FIELDS,
  createAuthenticatedData,
  createRoomAdmissionAuthenticatedData,
  decodeAuthenticatedData,
  decodeRoomAdmissionAuthenticatedData,
  decodeBase64Url,
  encodeBase64Url,
  fromJsonColumn,
  normalizeGroupContext,
  normalizeObservedMembers,
  normalizePreparedRoomConversationContext,
  requireBase64Url,
  requireNullableBase64Url,
  requireNullableUuid,
  requireSafeInteger,
  requireString,
  requireUuid,
  sortedObjectKeys
} from './contracts.js';
import {
  assertAttemptBytesMatch,
} from './externalJoins.js';
import {
  assertReservationMatchesCommit,
  buildPreparedRoomMlsRosterContext,
  deliveryDevicesForEvent,
  encryptedRoomEventAvailableFanout,
  expireOpenApplicationEventSequenceReservationsForGroup,
  filterPreparedRoomConversationContextForRosterPage,
  loadGenesisCreatorAuthorityDevice,
  filterReplayPreparedContextToRoomMemberDevices,
  getActiveRoomMlsMembership,
  insertDeliveryRowsForDevices,
  listActiveRoomMlsMembers,
  listPendingRoomLeafRemovalsInTransaction,
  listPendingRoomSelfLeavesInTransaction,
  loadAcceptedRoomEventReplay,
  listRoomMlsMemberDeviceIdSet,
  mapApplicationEventSequenceReservation,
  mapEventRow,
  mapExternalJoinInfoFromGroupRow,
  mapGroupRow,
  mapRequesterRoomMlsMembership,
  requireActiveRoomMlsDevice,
  requireExternalJoinInfoFromGroupRow,
  requireNotReplacementOldDevice,
  requireRoomConversation,
  requireTrustedDevice,
  roomConversationMlsAvailabilityDevices,
  roomHasAccessRevokedLeafInTransaction,
  syncRoomMlsMembers,
  upsertRoomMlsApplicationEventSnapshot
} from './mlsLifecycleKernel.js';
import {
  normalizeBaseContract,
  requireServerProfileIdMatches
} from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  assertSingleMutationRow,
  createCodedError,
  lockForUpdate,
  runAuthorityWriteTransaction,
  toJsonColumn
} from './transactionInfra.js';
import crypto from 'crypto';
import { sql } from 'kysely';

const APPLICATION_EVENT_SEQUENCE_RESERVATION_TTL_MS = 5 * 1000;

const PREPARE_CREATE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'authorizationId',
  'requesterDeviceId',
  'clientEventId'
]);

const COMMIT_CREATE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'authorizationId',
  'creatorDeviceId',
  'mlsGroupId',
  'groupInfo',
  'ratchetTree',
  'clientEventId',
  'bootstrapCommit',
  'externalJoinGroupInfo',
  'authenticatedData'
]);

const RESERVE_APPLICATION_EVENT_SEQUENCE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'roomId',
  'mlsGroupId',
  'senderDeviceId',
  'clientEventId'
]);

const ROOM_GROUP_SEQUENCE_HIGH_WATER_MARK_READ_FIELDS = Object.freeze([
  'serverProfileId',
  'roomId',
  'requesterDeviceId'
]);

async function requireRoomConversationCreateBootstrapAccess(trx, { userId, roomId, action, surface }) {
  try {
    await requireRoomAccess({ userId, roomId, action, surface, queryDb: trx });
    return;
  } catch (error) {
    if (
      error?.code !== 'CONVERSATION_ACCESS_DENIED'
      || error?.access?.reason !== 'private_room_membership_required'
    ) {
      throw error;
    }
    const room = await trx
      .selectFrom('rooms')
      .select([
        'id',
        'status',
        'room_type',
        'is_private',
        'encryption_mode',
        'created_by',
        'private_room_bootstrap_state'
      ])
      .where('id', '=', roomId)
      .executeTakeFirst();
    const isPendingPrivateCreator = Boolean(
      room &&
      String(room.status) === 'ENABLED' &&
      String(room.room_type) === 'text' &&
      String(room.encryption_mode) === 'mls_v2' &&
      (room.is_private === true || room.is_private === 1) &&
      String(room.private_room_bootstrap_state) === 'pending' &&
      String(room.created_by) === userId
    );
    if (!isPendingPrivateCreator) {
      throw error;
    }
  }
}

async function isPendingPrivateRoomBootstrap(trx, { roomId, userId = null }) {
  const room = await trx
    .selectFrom('rooms')
    .select([
      'id',
      'status',
      'room_type',
      'is_private',
      'encryption_mode',
      'created_by',
      'private_room_bootstrap_state'
    ])
    .where('id', '=', roomId)
    .executeTakeFirst();
  return Boolean(
    room &&
    String(room.status) === 'ENABLED' &&
    String(room.room_type) === 'text' &&
    String(room.encryption_mode) === 'mls_v2' &&
    (room.is_private === true || room.is_private === 1) &&
    String(room.private_room_bootstrap_state) === 'pending' &&
    (userId === null || String(room.created_by) === String(userId))
  );
}

async function loadCreateRoomAdmissionAuthorization({
  trx,
  roomId,
  userId,
  authorizationId,
  action,
  surface
}) {
  const normalizedAuthorizationId = requireNullableUuid(authorizationId, 'authorizationId');
  const queryDb = trx;
  await requireRoomConversationCreateBootstrapAccess(queryDb, {
    userId,
    roomId,
    action,
    surface
  });
  const room = await requireRoomConversation(queryDb, { roomId, forUpdate: false });
  const admissionAuthorizationRequired = room.is_private === true || room.is_private === 1;
  if (!admissionAuthorizationRequired) {
    if (normalizedAuthorizationId !== null) {
      throw new Error('public room MLS create requires authorizationId to be null');
    }
    return null;
  }
  if (normalizedAuthorizationId === null) {
    throw new Error('private room MLS create requires the reserved owner admission authorizationId');
  }
  const admissionAuthorization =
    await getStoredReservedOwnerRoomAdmissionAuthorizationByIdForGroupCreate({
      trx,
      roomId,
      authorizationId: normalizedAuthorizationId,
      ownerUserId: userId
    });
  if (admissionAuthorization.authorizationId !== normalizedAuthorizationId) {
    throw new Error(
      'private room MLS create authorizationId does not match the stored reserved owner self-authorization'
    );
  }
  return admissionAuthorization;
}

async function lockRoomMlsCreateAttempt(trx, roomId) {
  if (!isPostgres()) {
    return;
  }
  const lockKey = `room-conversation-mls-create:${requireString(roomId, 'roomId')}`;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx);
}

async function applicationEventSequenceReservationExpiresAt(trx) {
  const dbNow = await authorityClockInTransaction(trx);
  const expiresAt = new Date(dbNow.getTime() + APPLICATION_EVENT_SEQUENCE_RESERVATION_TTL_MS);
  armAuthorityExpiryAfterCommit(trx, { expiresAt, dbNow });
  return expiresAt;
}


async function markCreateAttemptStale(trx, { attemptId }) {
  await trx
    .updateTable('e2ee_conversation_create_attempts')
    .set({
      attempt_status: 'stale',
      stale_at: new Date(),
      updated_at: new Date()
    })
    .where('attempt_id', '=', attemptId)
    .where('attempt_status', '=', 'prepared')
    .execute();
}

function pageRoomMlsStateRoster(activeMembers, { rosterPageOffset, rosterPageLimit }) {
  const totalCount = activeMembers.length;
  if (rosterPageOffset > totalCount) {
    throw new Error('rosterPageOffset exceeds active room MLS roster size');
  }
  const pageMembers = activeMembers.slice(rosterPageOffset, rosterPageOffset + rosterPageLimit);
  const returnedCount = pageMembers.length;
  const nextOffset = rosterPageOffset + returnedCount < totalCount
    ? rosterPageOffset + returnedCount
    : null;
  return {
    activeMembers: pageMembers,
    rosterPage: {
      offset: rosterPageOffset,
      limit: rosterPageLimit,
      returnedCount,
      totalCount,
      nextOffset
    }
  };
}

async function loadExistingApplicationEventSequenceReservation(trx, {
  senderDeviceId,
  clientEventId
}) {
  const row = await trx
    .selectFrom('e2ee_application_event_sequence_reservations')
    .selectAll()
    .where('sender_device_id', '=', senderDeviceId)
    .where('client_event_id', '=', clientEventId)
    .$call(lockForUpdate)
    .executeTakeFirst();
  return row ? mapApplicationEventSequenceReservation(row) : null;
}

async function reissueApplicationEventSequenceReservation(trx, {
  existing,
  serverProfileId,
  roomId,
  mlsGroupId,
  groupSequence,
  epoch
}) {
  await assertRoomSequenceSlotFreeInTransaction(trx, { roomId, senderDeviceId: existing.senderDeviceId });
  await expireOpenApplicationEventSequenceReservationsForGroup(trx, {
    roomId,
    mlsGroupId,
    exceptReservationId: existing.reservationId
  });
  const snapshot = await upsertRoomMlsApplicationEventSnapshot(trx, {
    serverProfileId,
    roomId,
    mlsGroupId
  });
  const expiresAt = await applicationEventSequenceReservationExpiresAt(trx);
  await trx
    .updateTable('e2ee_application_event_sequence_reservations')
    .set({
      group_sequence: groupSequence,
      epoch,
      replay_prepared_context: toJsonColumn(snapshot.replayPreparedContext),
      snapshot_hash: snapshot.snapshotHash,
      expires_at: expiresAt,
      expired_at: null
    })
    .where('reservation_id', '=', existing.reservationId)
    .execute();
  return {
    ...existing,
    groupSequence,
    epoch,
    expiresAt: expiresAt.toISOString(),
    expiredAt: null,
    replayPreparedContext: snapshot.replayPreparedContext,
    snapshotHash: snapshot.snapshotHash
  };
}

export async function reserveEncryptedRoomEventSequence({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    RESERVE_APPLICATION_EVENT_SEQUENCE_FIELDS,
    'e2eeReserveEncryptedRoomEventSequence data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const senderDeviceId = requireUuid(data.senderDeviceId, 'senderDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const reserved = await admitRoomSequenceReservation({ roomId, socket, attempt: () => runAuthorityWriteTransaction(async (trx) => {
    if (await roomHasAccessRevokedLeafInTransaction(trx, { roomId })) {
      throw createCodedError('E2EE_ROOM_LEAF_REMOVAL_PENDING', 'room sends wait for a revoked member leaf removal');
    }
    await requireAnyRoomAccess({ userId, roomId, actions: ['send', 'edit_own', 'delete_own'], surface: 'e2ee_room_event_sequence_reservation', queryDb: trx });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: senderDeviceId,
      purpose: 'encrypted room event sequence reservation'
    });
    await requireInitialDirectInviteAccepted(trx, { roomId });
    await requireRoomConversation(trx, { roomId, forUpdate: false });
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!group) {
      throw new Error('room conversation MLS group was not found');
    }
    await requireActiveRoomMlsDevice(trx, { roomId, mlsGroupId, userId, deviceId: senderDeviceId });
    const groupSequence = Number(group.latest_sequence) + 1;
    const epoch = Number(group.epoch);
    const existing = await loadExistingApplicationEventSequenceReservation(trx, {
      senderDeviceId,
      clientEventId
    });
    if (existing) {
      assertReservationMatchesCommit(existing, {
        base,
        userId,
        roomId,
        mlsGroupId,
        groupSequence: existing.groupSequence,
        epoch: existing.epoch,
        senderDeviceId,
        clientEventId
      });
      if (existing.consumedAt !== null) {
        return existing;
      }
      if (existing.expiredAt !== null || normalizeDate(existing.expiresAt, 'reservation.expiresAt').getTime() <= (await authorityClockInTransaction(trx)).getTime()) {
        return await reissueApplicationEventSequenceReservation(trx, {
          existing,
          serverProfileId: base.serverProfileId,
          roomId,
          mlsGroupId,
          groupSequence,
          epoch
        });
      }
      if (existing.groupSequence !== groupSequence || existing.epoch !== epoch) {
        if (groupSequence < existing.groupSequence || epoch < existing.epoch) {
          throw createCodedError('E2EE_APP_EVENT_RESERVATION_STALE', 'encrypted room event reservation is stale');
        }
        return await reissueApplicationEventSequenceReservation(trx, {
          existing,
          serverProfileId: base.serverProfileId,
          roomId,
          mlsGroupId,
          groupSequence,
          epoch
        });
      }
      return existing;
    }
    await assertRoomSequenceSlotFreeInTransaction(trx, { roomId, senderDeviceId });
    await expireOpenApplicationEventSequenceReservationsForGroup(trx, { roomId, mlsGroupId });
    const snapshot = await upsertRoomMlsApplicationEventSnapshot(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId
    });
    const reservationId = crypto.randomUUID();
    const expiresAt = await applicationEventSequenceReservationExpiresAt(trx);
    await trx
      .insertInto('e2ee_application_event_sequence_reservations')
      .values({
        reservation_id: reservationId,
        server_profile_id: base.serverProfileId,
        room_id: roomId,
        mls_group_id: mlsGroupId,
        group_sequence: groupSequence,
        epoch,
        sender_user_id: userId,
        sender_device_id: senderDeviceId,
        client_event_id: clientEventId,
        replay_prepared_context: toJsonColumn(snapshot.replayPreparedContext),
        snapshot_hash: snapshot.snapshotHash,
        expires_at: expiresAt,
        consumed_event_id: null,
        consumed_at: null,
        expired_at: null,
        created_at: new Date()
      })
      .execute();
    return {
      reservationId,
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      clientEventId,
      senderUserId: userId,
      senderDeviceId,
      expiresAt: expiresAt.toISOString(),
      consumedAt: null,
      expiredAt: null,
      replayPreparedContext: snapshot.replayPreparedContext,
      snapshotHash: snapshot.snapshotHash
    };
  }) });
  if (reserved === ROOM_SEQUENCE_RESERVATION_ABANDONED) return reserved;
  return {
    serverProfileId: base.serverProfileId,
    reservationId: reserved.reservationId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    groupSequence: reserved.groupSequence,
    epoch: reserved.epoch,
    clientEventId,
    senderDeviceId,
    expiresAt: reserved.expiresAt,
    replayPreparedContext: reserved.replayPreparedContext
  };
}

export async function getRoomConversationMlsState({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'roomId',
    'requesterDeviceId',
    'rosterPageOffset',
    'rosterPageLimit'
  ], 'e2eeGetRoomConversationMlsState data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const rosterPageOffset = requireSafeInteger(data.rosterPageOffset, 'rosterPageOffset');
  const rosterPageLimit = requireSafeInteger(
    data.rosterPageLimit,
    'rosterPageLimit',
    { min: 1, max: E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT }
  );
  const stateTransactionBuilder = db().transaction();
  // Read-skew guard: the roster page and the prepared context must come from one
  // snapshot, or a concurrent membership commit makes them disagree and the read 500s.
  const stateSnapshotTransaction = isPostgres()
    ? stateTransactionBuilder.setIsolationLevel('repeatable read')
    : stateTransactionBuilder;
  const state = await stateSnapshotTransaction.execute(async (trx) => {
    const cleanupTask = await hasPendingAccountDeletionRoomTask({
      userId,
      roomId,
      actions: ['owner_transfer', 'signed_room_purge'],
      database: trx
    });
    if (!cleanupTask) {
      await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_room_state', queryDb: trx });
    }
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room conversation MLS state',
      forUpdate: false
    });
    await requireRoomConversation(trx, { roomId });
    const scope = await trx.selectFrom('e2ee_room_authority_scopes')
      .select(['room_incarnation_id', 'retired_at', sql`CAST(authority_revision AS TEXT)`.as('authority_revision')])
      .where('server_profile_id', '=', base.serverProfileId).where('room_id', '=', roomId).executeTakeFirstOrThrow();
    if (scope.retired_at !== null) throw createCodedError('E2EE_ROOM_AUTHORITY_RETIRED', 'Room authority has retired');
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .executeTakeFirst();
    const requesterMembership = group
      ? await getActiveRoomMlsMembership(trx, { roomId, deviceId: requesterDeviceId, forUpdate: false })
      : null;
    const mlsGroupId = group ? encodeBase64Url(group.mls_group_id) : null;
    const activeMembers = await listActiveRoomMlsMembers(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      forUpdate: false
    });
    const latestCommit = group
      ? await trx
        .selectFrom('e2ee_group_events')
        .selectAll()
        .where('room_id', '=', roomId)
        .where('mls_group_id', '=', group.mls_group_id)
        .where('event_kind', '=', 'mls_commit')
        .orderBy('group_sequence', 'desc')
        .limit(1)
        .executeTakeFirst()
      : null;
    // Members-only build: this response is roster-filtered anyway, and the
    // full room-authorized build fans out over every user in the deployment
    // (the hot spot on the enrollment/catch-up path).
    const preparedContext = group && requesterMembership
      ? normalizePreparedRoomConversationContext(
        await buildPreparedRoomMlsRosterContext(trx, {
          serverProfileId: base.serverProfileId,
          roomId,
          mlsGroupId,
          forUpdate: false
        }),
        {
          serverProfileId: base.serverProfileId,
          roomId,
          mlsGroupId
        }
      )
      : null;
    const rosterPage = pageRoomMlsStateRoster(activeMembers, {
      rosterPageOffset,
      rosterPageLimit
    });
    const memberDeviceIds = latestCommit
      ? await listRoomMlsMemberDeviceIdSet(trx, { roomId, mlsGroupId: group.mls_group_id })
      : null;
    return {
      authorityScope: { roomIncarnationId: scope.room_incarnation_id, serverAuthorityRevision: scope.authority_revision },
      group: mapGroupRow(group),
      externalJoinInfo: requesterMembership ? mapExternalJoinInfoFromGroupRow(group) : null,
      preparedContext: filterPreparedRoomConversationContextForRosterPage(
        preparedContext,
        rosterPage.activeMembers
      ),
      genesisCreatorDevice: group && requesterMembership
        ? await loadGenesisCreatorAuthorityDevice(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId })
        : null,
      requesterMembership: mapRequesterRoomMlsMembership(requesterMembership),
      latestCommit: latestCommit
        ? await attachRoomAdmissionAuthorizationEvidenceToEvent(trx, mapEventRow(latestCommit, { memberDeviceIds }))
        : null,
      activeMembers: rosterPage.activeMembers,
      rosterPage: rosterPage.rosterPage,
      pendingSelfLeaves: requesterMembership
        ? await listPendingRoomSelfLeavesInTransaction(trx, { roomId, limit: E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT }) : [],
      pendingLeafRemovals: requesterMembership
        ? (await listPendingRoomLeafRemovalsInTransaction(trx, { roomId, requesterUserId: userId, limit: E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT }))
          .map(({ deviceId, leafIndex }) => ({ deviceId, leafIndex }))
        : []
    };
  });
  return {
    serverProfileId: base.serverProfileId,
    roomId,
    requesterDeviceId,
    ...state
  };
}

export async function getRoomGroupSequenceHighWaterMark({ userId, data }) {
  assertDeliveryPersistenceReady();
  assertExactObject(data, ROOM_GROUP_SEQUENCE_HIGH_WATER_MARK_READ_FIELDS, 'e2eeGetRoomGroupSequenceHighWaterMark data');
  const serverProfileId = requireString(data.serverProfileId, 'serverProfileId');
  await requireServerProfileIdMatches(serverProfileId);
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  return await db().transaction().execute(async (trx) => {
    await requireTrustedDevice(trx, {
      serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room group sequence high-water-mark',
      forUpdate: false
    });
    await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_room_group_sequence_high_water_mark', queryDb: trx });
    const membership = await getActiveRoomMlsMembership(trx, { roomId, deviceId: requesterDeviceId, forUpdate: false });
    if (!membership) {
      throw createCodedError(ROOM_MLS_MEMBERSHIP_REQUIRED_CODE, 'active room MLS membership is required');
    }
    await requireRoomConversation(trx, { roomId });
    const group = await trx
      .selectFrom('e2ee_conversation_groups')
      .select(['mls_group_id', 'epoch'])
      .where('room_id', '=', roomId)
      .executeTakeFirst();
    if (!group) {
      throw createCodedError('E2EE_ROOM_MLS_GROUP_NOT_FOUND', 'room conversation MLS group is not available');
    }
    // Requester-scoped deliverable high-water-mark, NOT the raw
    // latest_sequence reservation counter: the counter also counts abandoned
    // reservations, pre-membership epochs, and events targeted at other
    // devices — none of which this device is entitled to receive, so using it
    // would make honest exclusions look like censorship. Mirror the
    // deliveryDevicesForEvent entitlement predicate instead.
    const deliverable = await trx
      .selectFrom('e2ee_group_events')
      .select((eb) => eb.fn.max('group_sequence').as('latest_sequence'))
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', group.mls_group_id)
      .where('epoch', '>=', Number(membership.added_epoch))
      .where(sql`(recipient_device_id IS NULL OR recipient_device_id = ${requesterDeviceId})`)
      .where(sql`(visible_event_type IS NULL OR visible_event_type <> ${MESSAGE_HIDE_EVENT_TYPE} OR sender_user_id = ${userId})`)
      .executeTakeFirst();
    return {
      serverProfileId,
      roomId,
      requesterDeviceId,
      epoch: Number(group.epoch),
      latestSequence: Number(deliverable?.latest_sequence || 0)
    };
  });
}

export async function prepareCreateRoomConversationMlsGroup({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, PREPARE_CREATE_FIELDS, 'e2eePrepareCreateRoomConversationMls data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const authorizationId = requireNullableUuid(data.authorizationId, 'authorizationId');
  const prepared = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_bootstrap', phase: 'prepare' }, async (trx) => {
  const roomAdmissionAuthorization = await loadCreateRoomAdmissionAuthorization({
    trx,
    roomId,
    userId,
    authorizationId,
    action: 'read',
    surface: 'e2ee_room_create_prepare'
  });
  const mlsGroupId = roomAdmissionAuthorization?.mlsGroupId
    ?? encodeBase64Url(crypto.randomBytes(32));
  const mlsGroupIdBytes = decodeBase64Url('mlsGroupId', mlsGroupId);
    await requireRoomConversationCreateBootstrapAccess(trx, {
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_create_prepare'
    });
    const requesterDevice = await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room conversation MLS create prepare',
      forUpdate: false
    });
    await requireNotReplacementOldDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room conversation MLS create prepare'
    });
    const room = await requireRoomConversation(trx, { roomId, forUpdate: false });
    const expectedAdmissionAuthorizationRequired = room.is_private === true || room.is_private === 1;
    if ((roomAdmissionAuthorization !== null) !== expectedAdmissionAuthorizationRequired) {
      throw new Error(
        'room admission authorization does not match server-verified room admission policy'
      );
    }
    const replay = await trx
      .selectFrom('e2ee_conversation_create_attempts')
      .selectAll()
      .where('requester_device_id', '=', requesterDeviceId)
      .where('client_event_id', '=', clientEventId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const existing = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (
      existing
      && roomAdmissionAuthorization !== null
      && encodeBase64Url(existing.mls_group_id) !== roomAdmissionAuthorization.mlsGroupId
    ) {
      throw new Error('existing private room MLS group does not match the reserved mlsGroupId');
    }
    if (existing) {
      throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'bootstrap authority no longer selects an absent room group');
    }
    // Only the creator signs the initial single-leaf group.
    const context = normalizePreparedRoomConversationContext(
      await buildPreparedRoomMlsRosterContext(trx, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId,
        forUpdate: false,
        extraDevices: [{ userId, deviceId: requesterDeviceId, credential: requesterDevice.credential }]
      }),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId
      }
    );
    const authenticatedDataFields = {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      groupSequence: 1,
      epoch: 0,
      eventKind: 'mls_commit',
      senderUserId: userId,
      senderDeviceId: requesterDeviceId,
      clientEventId
    };
    const authenticatedData = roomAdmissionAuthorization === null
      ? createAuthenticatedData(authenticatedDataFields)
      : createRoomAdmissionAuthenticatedData({
        ...authenticatedDataFields,
        admissionAuthorizationId: roomAdmissionAuthorization.authorizationId,
        admissionAuthorizationHash: roomAdmissionAuthorization.canonicalHash
      });
    await lockRoomMlsCreateAttempt(trx, roomId);
    const activeAttempt = await trx
      .selectFrom('e2ee_conversation_create_attempts')
      .select(['attempt_id', 'requester_user_id', 'requester_device_id', 'created_at'])
      .where('room_id', '=', roomId)
      .where('attempt_status', '=', 'prepared')
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (activeAttempt) {
      if (String(activeAttempt.requester_device_id) !== String(requesterDeviceId)) {
        throw createCodedError('E2EE_ROOM_MLS_CREATE_IN_PROGRESS', 'room MLS create is already in progress on another device');
      }
      await markCreateAttemptStale(trx, { attemptId: activeAttempt.attempt_id });
    }
    await trx
      .insertInto('e2ee_conversation_create_attempts')
      .values({
        attempt_id: crypto.randomUUID(),
        authority_transition_id: data.transitionId,
        room_id: roomId,
        mls_group_id: mlsGroupIdBytes,
        server_profile_id: base.serverProfileId,
        requester_user_id: userId,
        requester_device_id: requesterDeviceId,
        client_event_id: clientEventId,
        attempt_status: 'prepared',
        group_sequence: 1,
        epoch: 0,
        authenticated_data_bytes: authenticatedData.bytes,
        authenticated_data_json: toJsonColumn(authenticatedData.json),
        admission_authorization_id: roomAdmissionAuthorization?.authorizationId ?? null,
        prepared_context: toJsonColumn(context)
      })
      .executeTakeFirstOrThrow();
    return {
      group: null,
      externalJoinInfo: null,
      preparedContext: context,
      requesterMembership: null,
      latestCommit: null,
      activeMembers: [],
      clientEventId,
      authenticatedData: authenticatedData.encoded,
      roomAdmissionAuthorization: roomAdmissionAuthorization?.roomAdmissionAuthorization ?? null
    };
  });
  return {
    authorityTransition: prepared.authorityTransition,
    roomIncarnationId: prepared.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: prepared.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: prepared.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    roomId,
    requesterDeviceId,
    ...prepared
  };
}

export async function commitCreateRoomConversationMlsGroup({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, COMMIT_CREATE_FIELDS, 'e2eeCommitCreateRoomConversationMls data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const authorizationId = requireNullableUuid(data.authorizationId, 'authorizationId');
  const creatorDeviceId = requireUuid(data.creatorDeviceId, 'creatorDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const groupInfo = requireBase64Url(data.groupInfo, 'groupInfo');
  const ratchetTree = requireNullableBase64Url(data.ratchetTree, 'ratchetTree');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const mlsMessage = decodeBase64Url('bootstrapCommit', data.bootstrapCommit);
  const externalJoinGroupInfo = decodeBase64Url('externalJoinGroupInfo', data.externalJoinGroupInfo);
  const created = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_bootstrap', phase: 'commit' }, async (trx) => {
  const roomAdmissionAuthorization = await loadCreateRoomAdmissionAuthorization({
    trx,
    roomId,
    userId,
    authorizationId,
    action: 'read',
    surface: 'e2ee_room_create_commit'
  });
  if (
    roomAdmissionAuthorization !== null
    && roomAdmissionAuthorization.mlsGroupId !== mlsGroupIdText
  ) {
    throw new Error('private room MLS create commit must use the reserved mlsGroupId');
  }
  const authenticatedDataFields = {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    groupSequence: 1,
    epoch: 0,
    eventKind: 'mls_commit',
    senderUserId: userId,
    senderDeviceId: creatorDeviceId,
    clientEventId
  };
  const aad = roomAdmissionAuthorization === null
    ? decodeAuthenticatedData(data.authenticatedData, authenticatedDataFields)
    : decodeRoomAdmissionAuthenticatedData(data.authenticatedData, {
      ...authenticatedDataFields,
      admissionAuthorizationId: roomAdmissionAuthorization.authorizationId,
      admissionAuthorizationHash: roomAdmissionAuthorization.canonicalHash
    });
    await requireRoomConversationCreateBootstrapAccess(trx, {
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_create_commit'
    });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: creatorDeviceId,
      purpose: 'room conversation MLS create commit',
      forUpdate: false
    });
    await requireNotReplacementOldDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: creatorDeviceId,
      purpose: 'room conversation MLS create commit'
    });
    const room = await requireRoomConversation(trx, { roomId, forUpdate: false });
    const expectedAdmissionAuthorizationRequired = room.is_private === true || room.is_private === 1;
    if ((roomAdmissionAuthorization !== null) !== expectedAdmissionAuthorizationRequired) {
      throw new Error(
        'room admission authorization does not match server-verified room admission policy'
      );
    }
    const replay = await loadAcceptedRoomEventReplay(trx, {
      roomId,
      mlsGroupId,
      senderDeviceId: creatorDeviceId,
      clientEventId,
      eventKind: 'mls_commit',
      groupSequence: authenticatedDataFields.groupSequence,
      epoch: authenticatedDataFields.epoch,
      mlsMessage,
      authenticatedDataBytes: aad.bytes
    });
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
    const attempt = await trx
      .selectFrom('e2ee_conversation_create_attempts')
      .selectAll()
      .where('requester_device_id', '=', creatorDeviceId)
      .where('client_event_id', '=', clientEventId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!attempt) {
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_NOT_FOUND', 'room MLS create commit requires a prepared attempt');
    }
    if (String(attempt.room_id) !== roomId || String(attempt.requester_user_id) !== userId) {
      throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'clientEventId was prepared for a different room MLS create attempt');
    }
    if (String(attempt.attempt_status) !== 'prepared') {
      await markCreateAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_EXPIRED', 'room MLS create attempt is not prepared');
    }
    const attemptAuthorizationId = attempt.admission_authorization_id === null
      ? null
      : String(attempt.admission_authorization_id);
    if (attemptAuthorizationId !== authorizationId) {
      throw createCodedError(
        'E2EE_IDEMPOTENCY_CONFLICT',
        'room MLS create attempt uses a different room admission authorization'
      );
    }
    assertAttemptBytesMatch(attempt, {
      mlsGroupId,
      authenticatedData: aad,
      label: 'room MLS create commit'
    });
    if (Number(attempt.group_sequence) !== 1 || Number(attempt.epoch) !== 0) {
      await markCreateAttemptStale(trx, { attemptId: attempt.attempt_id });
      throw createCodedError('E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS create attempt sequence is stale');
    }
    const rawPreparedContext = fromJsonColumn(
      attempt.prepared_context,
      'e2ee_conversation_create_attempts.prepared_context'
    );
    let preparedContext;
    try {
      preparedContext = normalizePreparedRoomConversationContext(rawPreparedContext, {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      });
    } catch (error) {
      const wrapped = new Error(
        `room MLS create attempt ${String(attempt.attempt_id)} preparedContext is invalid ` +
        `topLevelKeys=${sortedObjectKeys(rawPreparedContext)} ` +
        `groupContextKeys=${sortedObjectKeys(rawPreparedContext.groupContext)}: ` +
        `${error?.message || String(error)}`
      );
      wrapped.cause = error;
      throw wrapped;
    }
    const groupContext = normalizeGroupContext(preparedContext.groupContext, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText
    }, 'createAttempt.preparedContext.groupContext');
    if (
      groupContext.admissionAuthorizationRequired
      !== expectedAdmissionAuthorizationRequired
    ) {
      throw new Error(
        'groupContext.admissionAuthorizationRequired does not match server-verified room admission policy'
      );
    }
    const observed = observeRoomConversationMlsGroup({
      groupInfo,
      ratchetTree,
      groupContext,
      identityAuthority: preparedContext.identityAuthority
    });
    if (observed.mlsGroupId !== mlsGroupIdText) {
      throw new Error('observed MLS group id does not match the prepared mlsGroupId');
    }
    if (Number(observed.epoch) !== 0) {
      throw new Error('bootstrap GroupInfo must describe epoch 0');
    }
    const observedCommit = validateRoomConversationMlsCommit({
      observerSnapshot: observed.observerSnapshot,
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      mlsMessage: data.bootstrapCommit,
      cachedProposals: []
    });
    if (observedCommit.acceptedEpoch !== 1) {
      throw new Error('bootstrap commit must advance to epoch 1');
    }
    if (observedCommit.authenticatedData !== aad.encoded) {
      throw new Error('bootstrap commit authenticated data does not match');
    }
    if (observedCommit.isExternal) {
      throw new Error('bootstrap commit must be sent by the creator as an existing member');
    }
    if (observedCommit.appliedProposalCount !== 0) {
      throw new Error('bootstrap commit must not apply proposals');
    }
    const observedJoinInfo = observeRoomMlsPublicationOfAcceptedState({
      groupInfo: data.externalJoinGroupInfo,
      ratchetTree: null,
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      acceptedObserverSnapshot: observedCommit.observerSnapshot
    });
    try {
      await trx
        .insertInto('e2ee_conversation_groups')
        .values({
          room_id: roomId,
          mls_group_id: mlsGroupId,
          server_profile_id: base.serverProfileId,
          ciphersuite: E2EE_CIPHERSUITE,
          mls_protocol_version: E2EE_MLS_PROTOCOL_VERSION,
          group_context: toJsonColumn(groupContext),
          epoch: Number(observedCommit.acceptedEpoch),
          latest_sequence: 1,
          history_transfer_enabled: groupContext.historyTransferEnabled,
          created_by_device_id: creatorDeviceId,
          external_join_id: crypto.randomUUID(),
          external_join_epoch: Number(observedJoinInfo.epoch),
          external_join_group_info: externalJoinGroupInfo,
          external_join_ratchet_tree: null,
          external_join_created_by_device_id: creatorDeviceId,
          external_join_created_at: new Date(),
          updated_at: new Date()
        })
        .execute();
    } catch (error) {
      if (error?.code === '23505') {
        throw createCodedError('E2EE_GROUP_ALREADY_EXISTS', 'room conversation MLS group already exists');
      }
      throw error;
    }
    const createdGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    await syncRoomMlsMembers(trx, {
      roomId,
      mlsGroupId,
      members: normalizeObservedMembers(observedCommit.members, 'observedCommit'),
      epoch: Number(observedCommit.acceptedEpoch)
    });
    await trx
      .insertInto('e2ee_mls_observer_states')
      .values({
        room_id: roomId,
        mls_group_id: mlsGroupId,
        ...observerSnapshotWriteColumns(observedCommit.observerSnapshot),
        group_context: toJsonColumn(groupContext),
        current_epoch: Number(observedCommit.acceptedEpoch),
        updated_sequence: 1,
        updated_at: new Date()
      })
      .execute();
    const createReplayMemberDeviceIds = await listRoomMlsMemberDeviceIdSet(trx, { roomId, mlsGroupId });
    createReplayMemberDeviceIds.add(creatorDeviceId);
    const inserted = await trx
      .insertInto('e2ee_group_events')
      .values({
        room_id: roomId,
        mls_group_id: mlsGroupId,
        group_sequence: 1,
        epoch: 0,
        event_kind: 'mls_commit',
        visible_event_type: null,
        sender_user_id: userId,
        sender_device_id: creatorDeviceId,
        recipient_device_id: null,
        client_event_id: clientEventId,
        mls_message: mlsMessage,
        authenticated_data_bytes: aad.bytes,
        authenticated_data_json: toJsonColumn(aad.json),
        admission_authorization_id: roomAdmissionAuthorization?.authorizationId ?? null,
        replay_prepared_context: toJsonColumn(
          filterReplayPreparedContextToRoomMemberDevices(preparedContext, createReplayMemberDeviceIds)
        ),
        server_profile_id: base.serverProfileId,
        ciphersuite: E2EE_CIPHERSUITE,
        mls_protocol_version: E2EE_MLS_PROTOCOL_VERSION
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (await isPendingPrivateRoomBootstrap(trx, { roomId, userId })) {
      await withPrivateRoomMembershipMutationInTransaction({
        trx,
        roomId,
        transitionId: data.transitionId,
        operationId: data.operationId,
        operationKind: 'create_finalize',
        actorUserId: userId,
        actorDeviceId: creatorDeviceId,
        evidence: { reserveOperationId: roomAdmissionAuthorization.reserveOperationId, bootstrapEventId: Number(inserted.event_id) },
        fn: ctx => finalizeReservedPrivateRoomCreation(ctx, {
          reserveOperationId: roomAdmissionAuthorization.reserveOperationId,
          bootstrapEventId: Number(inserted.event_id),
          creatorUserId: userId,
          bootstrapCanonicalDeltaHash: crypto.createHash('sha256').update(mlsMessage).digest('base64url')
        })
      });
    }
    const deliveryDevices = await deliveryDevicesForEvent(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId,
      eventEpoch: Number(observedCommit.acceptedEpoch)
    });
    await insertDeliveryRowsForDevices(trx, {
      eventId: Number(inserted.event_id),
      devices: deliveryDevices,
      senderDeviceId: creatorDeviceId
    });
    const createAttemptUpdate = await trx
      .updateTable('e2ee_conversation_create_attempts')
      .set({
        attempt_status: 'committed',
        committed_event_id: Number(inserted.event_id),
        external_join_id: String(createdGroup.external_join_id),
        committed_at: new Date(),
        updated_at: new Date()
      })
      .where('attempt_id', '=', attempt.attempt_id)
      .where('attempt_status', '=', 'prepared')
      .executeTakeFirst();
    assertSingleMutationRow(createAttemptUpdate, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS create attempt changed during commit');
    const availabilityDevices = await roomConversationMlsAvailabilityDevices(trx, {
      serverProfileId: base.serverProfileId,
      roomId
    });
    return {
      group: mapGroupRow(createdGroup),
      externalJoinInfo: requireExternalJoinInfoFromGroupRow(createdGroup),
      event: await attachRoomAdmissionAuthorizationEvidenceToEvent(trx, mapEventRow(inserted)),
      deliveryDevices,
      availabilityDevices
    };
  });
  if (authorizationId !== null) await publishCommittedPrivateRoomBootstrap(roomId);
  const response = {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    group: created.group,
    event: created.event,
    externalJoinInfo: created.externalJoinInfo
  };
  const pushPayload = {
    authorityTransition: created.authorityTransition,
    roomIncarnationId: created.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: created.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: created.authorityTransition.transitionRevision,
    serverProfileId: response.serverProfileId,
    roomId: response.roomId,
    mlsGroupId: response.mlsGroupId,
    group: response.group,
    event: response.event,
    externalJoinInfo: response.externalJoinInfo
  };
  return {
    authorityTransition: created.authorityTransition,
    roomIncarnationId: created.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: created.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: created.authorityTransition.transitionRevision,
    ...response,
    postAckTask: authorizationId === null
      ? null
      : () => publishCreatedPrivateRoomInvites({ roomId, ownerUserId: userId }),
    postAckFanout: [
      ...encryptedRoomEventAvailableFanout(base.serverProfileId, created),
      {
        event: 'e2eeRoomConversationMlsCreated',
        targets: created.availabilityDevices,
        data: pushPayload
      }
    ]
  };
}

export {
  APPLICATION_EVENT_SEQUENCE_RESERVATION_TTL_MS,
  PREPARE_CREATE_FIELDS,
  COMMIT_CREATE_FIELDS,
  RESERVE_APPLICATION_EVENT_SEQUENCE_FIELDS,
  ROOM_GROUP_SEQUENCE_HIGH_WATER_MARK_READ_FIELDS,
  requireRoomConversationCreateBootstrapAccess,
  isPendingPrivateRoomBootstrap,
  lockRoomMlsCreateAttempt,
  applicationEventSequenceReservationExpiresAt,
  markCreateAttemptStale,
  pageRoomMlsStateRoster,
  loadExistingApplicationEventSequenceReservation
};

import { loadRoomMlsObserverStateForCommit, observeRoomMlsPublicationOfAcceptedState } from './roomMlsObserverState.js';
import { ROOM_AUTHORITY_REQUEST_FIELDS, ROOM_EXTERNAL_JOIN_PUBLICATION_COMMITTED_STATUS } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction } from './mlsLifecycleKernel.js';
import { requireRoomAccess } from '../conversationAccessService.js';
import { isoTimestamp } from '../serverDateTime.js';
import {
  BASE_CONTRACT_FIELDS,
  decodeBase64Url,
  encodeBase64Url,
  fromJsonColumn,
  normalizeGroupContext,
  normalizePreparedRoomConversationContext,
  requireBase64Url,
  requireNullableBase64Url,
  requireUuid,
  SETTLED_ATTEMPT_PREPARED_CONTEXT
} from './contracts.js';
import {
  buildPreparedRoomMlsRosterContext,
  requireActiveRoomMlsDevice,
  requireExternalJoinInfoFromGroupRow,
  requireRoomConversation,
  requireTrustedDevice
} from './mlsLifecycleKernel.js';
import { normalizeBaseContract } from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  assertSingleMutationRow,
  createCodedError,
  lockForUpdate,
  toJsonColumn
} from './transactionInfra.js';
import crypto from 'crypto';

const ROOM_MLS_PUBLICATION_TTL_MS = 2 * 60 * 1000;

const ROOM_MLS_PUBLICATION_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

const ROOM_MLS_PUBLICATION_RATE_LIMIT_MAX = 3;

const PUBLISH_EXTERNAL_JOIN_INFO_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'roomId',
  'requesterDeviceId',
  'mlsGroupId',
  'externalJoinId',
  'clientEventId',
  'externalJoinGroupInfo',
  'ratchetTree'
]);

function roomMlsPublicationExpiresAt() {
  return new Date(Date.now() + ROOM_MLS_PUBLICATION_TTL_MS);
}

function roomMlsPublicationRateLimitWindowStart() {
  return new Date(Date.now() - ROOM_MLS_PUBLICATION_RATE_LIMIT_WINDOW_MS);
}

function mapExternalJoinPublicationRow(row) {
  return {
    publicationId: String(row.publication_id),
    roomId: String(row.room_id),
    mlsGroupId: encodeBase64Url(row.mls_group_id),
    requesterUserId: String(row.requester_user_id),
    requesterDeviceId: String(row.requester_device_id),
    clientEventId: String(row.client_event_id),
    publicationStatus: String(row.publication_status),
    previousExternalJoinId: String(row.previous_external_join_id),
    nextExternalJoinId: String(row.next_external_join_id),
    groupSequence: Number(row.group_sequence),
    epoch: Number(row.epoch),
    expiresAt: isoTimestamp(row.expires_at, 'externalJoinPublication.expiresAt'),
    createdAt: isoTimestamp(row.created_at, 'externalJoinPublication.createdAt'),
    updatedAt: isoTimestamp(row.updated_at, 'externalJoinPublication.updatedAt')
  };
}





async function countRecentExternalJoinPublications(trx, { roomId, requesterDeviceId, createdSince }) {
  let query = trx
    .selectFrom('e2ee_conversation_external_join_publications')
    .select((eb) => eb.fn.count('publication_id').as('publication_count'))
    .where('room_id', '=', roomId)
    .where('requester_device_id', '=', requesterDeviceId)
    .where('publication_status', 'in', [ROOM_EXTERNAL_JOIN_PUBLICATION_COMMITTED_STATUS, 'expired']);

  query = query.where('created_at', '>=', createdSince);

  const row = await query.executeTakeFirstOrThrow();
  return Number(row.publication_count);
}

async function requireActiveRoomMlsSigner(trx, { roomId, mlsGroupId, userId, deviceId, leafIndex }) {
  const row = await trx
    .selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .select(['member.device_id'])
    .where('member.room_id', '=', roomId)
    .where('member.mls_group_id', '=', mlsGroupId)
    .where('member.user_id', '=', userId)
    .where('member.device_id', '=', deviceId)
    .where('member.leaf_index', '=', leafIndex)
    .where('member.member_state', '=', 'active')
    .where('device.trust_state', '=', 'trusted')
    .executeTakeFirst();
  if (!row) {
    throw new Error('externalJoinGroupInfo signer is not the requesting active room MLS member');
  }
  return row;
}

export async function publishRoomConversationExternalJoinInfo({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(
    data,
    PUBLISH_EXTERNAL_JOIN_INFO_FIELDS,
    'e2eePublishRoomConversationExternalJoinInfo data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const externalJoinId = requireUuid(data.externalJoinId, 'externalJoinId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const externalJoinGroupInfo = decodeBase64Url('externalJoinGroupInfo', data.externalJoinGroupInfo);
  const ratchetTree = requireNullableBase64Url(data.ratchetTree, 'ratchetTree');
  const published = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_external_join_publish', phase: 'commit' }, async (trx) => {
    await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_room_external_join_publish', queryDb: trx });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room conversation MLS external join publication',
      forUpdate: false
    });
    await requireRoomConversation(trx, { roomId, forUpdate: false });
    const replay = await trx
      .selectFrom('e2ee_conversation_external_join_publications')
      .selectAll()
      .where('requester_device_id', '=', requesterDeviceId)
      .where('client_event_id', '=', clientEventId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (replay) { throw createCodedError('E2EE_AUTHORITY_TRANSITION_CONFLICT', 'room operation already has a domain record'); }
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
    const currentExternalJoinInfo = requireExternalJoinInfoFromGroupRow(group);
    if (currentExternalJoinInfo.externalJoinId !== externalJoinId) {
      throw createCodedError('E2EE_ROOM_MLS_PUBLICATION_STALE', 'room MLS external join info changed');
    }
    await requireActiveRoomMlsDevice(trx, {
      roomId,
      mlsGroupId,
      userId,
      deviceId: requesterDeviceId
    });
    const recentPublicationCount = await countRecentExternalJoinPublications(trx, {
      roomId,
      requesterDeviceId,
      createdSince: roomMlsPublicationRateLimitWindowStart()
    });
    if (recentPublicationCount >= ROOM_MLS_PUBLICATION_RATE_LIMIT_MAX) {
      throw createCodedError('E2EE_ROOM_MLS_PUBLICATION_RATE_LIMITED', 'room MLS external join publication rate limit exceeded');
    }
    const groupContext = normalizeGroupContext(
      fromJsonColumn(group.group_context, 'e2ee_conversation_groups.group_context'),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      },
      'publishExternalJoin.group_context'
    );
    const preparedContext = normalizePreparedRoomConversationContext(
    await buildPreparedRoomMlsRosterContext(trx, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      forUpdate: false
    }),
      {
        serverProfileId: base.serverProfileId,
        roomId,
        mlsGroupId: mlsGroupIdText
      }
    );
    const observerState = await loadRoomMlsObserverStateForCommit(trx, { serverProfileId: base.serverProfileId, roomId, mlsGroupId, mlsGroupIdText });
    const observedJoinInfo = observeRoomMlsPublicationOfAcceptedState({
      groupInfo: data.externalJoinGroupInfo,
      ratchetTree,
      groupContext,
      identityAuthority: preparedContext.identityAuthority,
      acceptedObserverSnapshot: encodeBase64Url(observerState.external_snapshot)
    });
    await requireActiveRoomMlsSigner(trx, {
      roomId,
      mlsGroupId,
      userId,
      deviceId: requesterDeviceId,
      leafIndex: Number(observedJoinInfo.signerLeafIndex)
    });
    const nextExternalJoinId = crypto.randomUUID();
    const groupUpdate = await trx
      .updateTable('e2ee_conversation_groups')
      .set({
        external_join_id: nextExternalJoinId,
        external_join_epoch: Number(observedJoinInfo.epoch),
        external_join_group_info: externalJoinGroupInfo,
        external_join_ratchet_tree: ratchetTree === null ? null : decodeBase64Url('ratchetTree', ratchetTree),
        external_join_created_by_device_id: requesterDeviceId,
        external_join_created_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .where('external_join_id', '=', externalJoinId)
      .executeTakeFirst();
    assertSingleMutationRow(groupUpdate, 'E2EE_ROOM_MLS_PUBLICATION_STALE', 'room MLS external join info changed during publication');
    await trx
      .updateTable('e2ee_conversation_external_join_attempts')
      .set({
        attempt_status: 'stale',
        prepared_context: toJsonColumn(SETTLED_ATTEMPT_PREPARED_CONTEXT),
        stale_at: new Date(),
        updated_at: new Date()
      })
      .where('room_id', '=', roomId)
      .where('external_join_id', '=', externalJoinId)
      .where('attempt_status', '=', 'prepared')
      .execute();
    const insertedPublication = await trx
      .insertInto('e2ee_conversation_external_join_publications')
      .values({
        publication_id: crypto.randomUUID(),
        room_id: roomId,
        mls_group_id: mlsGroupId,
        server_profile_id: base.serverProfileId,
        requester_user_id: userId,
        requester_device_id: requesterDeviceId,
        client_event_id: clientEventId,
        publication_status: ROOM_EXTERNAL_JOIN_PUBLICATION_COMMITTED_STATUS,
        previous_external_join_id: externalJoinId,
        next_external_join_id: nextExternalJoinId,
        group_sequence: Number(group.latest_sequence),
        epoch: Number(group.epoch),
        published_group_info: externalJoinGroupInfo,
        published_ratchet_tree: ratchetTree === null ? null : decodeBase64Url('ratchetTree', ratchetTree),
        expires_at: roomMlsPublicationExpiresAt(),
        committed_at: new Date(),
        updated_at: new Date()
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const updatedGroup = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    return {
      externalJoinInfo: requireExternalJoinInfoFromGroupRow(updatedGroup),
      publication: mapExternalJoinPublicationRow(insertedPublication)
    };
  });
  return {
    authorityTransition: published.authorityTransition,
    roomIncarnationId: published.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: published.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: published.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    externalJoinInfo: published.externalJoinInfo,
    publication: published.publication
  };
}

export {
  ROOM_MLS_PUBLICATION_TTL_MS,
  ROOM_MLS_PUBLICATION_RATE_LIMIT_WINDOW_MS,
  ROOM_MLS_PUBLICATION_RATE_LIMIT_MAX,
  PUBLISH_EXTERNAL_JOIN_INFO_FIELDS,
  roomMlsPublicationExpiresAt,
  roomMlsPublicationRateLimitWindowStart,
  mapExternalJoinPublicationRow,
  countRecentExternalJoinPublications,
  requireActiveRoomMlsSigner
};

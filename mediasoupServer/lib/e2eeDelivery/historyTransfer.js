import { SocketClientError } from '../SocketClientError.js';
import {
  CONVERSATION_ACCESS_DENIED_CODE,
  HISTORY_TRANSFER_MAX_CHUNK_CIPHERTEXT_BYTES,
  HISTORY_TRANSFER_MAX_CHUNK_COUNT,
  HISTORY_TRANSFER_MAX_TOTAL_CHUNK_COUNT,
  HISTORY_TRANSFER_PROTOCOL,
  HISTORY_TRANSFER_SOURCE_REFUSAL_REASONS
} from '../../../shared/e2eeDeliveryContract.mjs';
import { decideHistoryGrantSubmission, historyTransferApprovalOwner, requireCurrentHistoryTransferProtocol } from './historyTransferAdmission.js';
import { isoTimestamp, normalizeDate } from '../serverDateTime.js';
import { requireRoomHistoryTransferAccess, evaluateRoomHistoryTransferAccess } from '../conversationAccessService.js';
import { createPermissionChecker } from '../rbac.js';
import { decodePublicDeviceCredential } from '../e2eeDeviceCredentialDb.js';
import {
  db,
  withOperationProtectedTableScope
} from '../kyselyDb.js';
import {
  BASE_CONTRACT_FIELDS,
  decodeBase64Url,
  deliveryMembershipGeneration,
  encodeBase64Url,
  requireCurrentPrivateRoomMembershipGeneration,
  requireNullableSafeInteger,
  requireSafeInteger,
  requireString,
  requireUuid,
  USER_VISIBLE_APPLICATION_EVENT_KINDS
} from './contracts.js';
import {
  requireActiveRoomMlsMember,
  requireRoomConversation,
  requireTrustedDevice
} from './mlsLifecycleKernel.js';
import { normalizeBaseContract } from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  assertAuthorityWriteTransaction,
  createCodedError,
  lockForUpdate,
  runAuthorityWriteTransaction
} from './transactionInfra.js';
import crypto from 'crypto';

const HISTORY_TRANSFER_KINDS = new Set(['linked_device', 'member_history']);
const HISTORY_REQUEST_TTL_MS = 10 * 60 * 1000;
const IMPORTED_EVENT_BATCH_SIZE = 500;
const HISTORY_TRANSFER_FAILURE_MESSAGES = Object.freeze({
  E2EE_HISTORY_TRANSFER_SENDER_UNTRUSTED: 'This history came from a device you untrusted. Request it again from a trusted device.',
  E2EE_HISTORY_TRANSFER_REQUESTER_UNTRUSTED: 'This device is no longer trusted, so it cannot receive this history.',
  E2EE_HISTORY_TRANSFER_RETENTION_EXPIRED: 'The server removed this history before this device received it. Request it again.',
  E2EE_HISTORY_TRANSFER_TOO_LARGE: 'This room has more history than one transfer can carry. It stays on your other device.',
  E2EE_HISTORY_TRANSFER_RECORD_TOO_LARGE: 'One message is larger than one transfer can carry. Nothing was sent.',
  E2EE_HISTORY_TRANSFER_SNAPSHOT_CONFLICT: 'History changed while sending. Request it again.'
});

// `member_history` hands another account's device the plaintext history of
// a room, so it requires an EXPLICIT per-room join boundary — never a
// global-role-only + auto-MLS-enrollment shortcut (fail-closed):
//   private room -> private_room_members membership (roomIsPrivate)
//   public room  -> room-scoped RBAC role (grantRoomPolicyMember), i.e.
//                   hasExplicitRoomScope
// One definition, re-checked on every surface that creates, lists, grants,
// fetches or decides a member_history transfer: access revoked after creation
// must stop the transfer at the next surface it touches.
function requireHistoryTransferJoinBoundary(access, { transferKind, surface }) {
  if (transferKind !== 'member_history') {
    return;
  }
  const hasJoinBoundary =
    access.policy.roomIsPrivate === true ||
    access.policy.hasExplicitRoomScope === true;
  if (!hasJoinBoundary) {
    throw createCodedError(
      'E2EE_HISTORY_TRANSFER_MEMBERSHIP_REQUIRED',
      `${surface} requires an explicit per-room membership grant`
    );
  }
}

     async function expireStaleHistoryTransferRequests(trx, { roomId }) {
  const result = await trx
    .updateTable('e2ee_history_transfer_requests')
    .set({ status: 'expired', decided_at: new Date() })
    .where('room_id', '=', roomId)
    .where('status', '=', 'pending')
    .where('expires_at', '<=', new Date())
    .executeTakeFirst();
  return Number(result?.numUpdatedRows ?? 0);
}

async function settleHistoryTransferRequest(trx, requestId, outcome) {
  const now = new Date();
  await trx.updateTable('e2ee_history_grants').set({ voided_at: now }).where('request_id', '=', requestId).where('voided_at', 'is', null).execute();
  if (outcome.status === 'failed') {
    if (!Object.hasOwn(HISTORY_TRANSFER_FAILURE_MESSAGES, outcome.failureReason)) throw new Error('history transfer failure reason is not supported');
    return await trx.updateTable('e2ee_history_transfer_requests').set({ status: 'failed', failure_reason: outcome.failureReason, decided_at: now }).where('request_id', '=', requestId).returningAll().executeTakeFirstOrThrow();
  }
  if (outcome.status !== 'pending') throw new Error('history transfer settlement outcome is not supported');
  return await trx.updateTable('e2ee_history_transfer_requests').set({ status: 'pending', failure_reason: null, decided_at: null, decided_by_user_id: null, expires_at: new Date(now.getTime() + HISTORY_REQUEST_TTL_MS) }).where('request_id', '=', requestId).returningAll().executeTakeFirstOrThrow();
}

function ownerGrantSetComplete(grants) {
  const owner = historyTransferApprovalOwner(grants);
  if (owner === null) return false;
  const ownerRows = grants.filter(row => String(row.sender_device_id) === owner);
  return ownerRows.length === Number(ownerRows[0].grant_chunk_count);
}

async function requireHistoryTransferDevice(trx, access, { roomId, deviceId }) {
  if (access.reason !== 'retained_history') await requireActiveRoomMlsMember(trx, { roomId, deviceId });
}

function requireRetainedHistoryTransferRange(access, request) {
  if (access.reason !== 'retained_history') return;
  if (request.end_event_id === null || Number(request.end_event_id) > access.retainedHistoryEndEventId) {
    throw new SocketClientError(CONVERSATION_ACCESS_DENIED_CODE, 'This transfer extends beyond room removal.');
  }
}

async function hasTrustedHistoryTransferSource(trx, request, deviceIds) {
  if (request.transfer_kind === 'linked_device') {
    const access = await evaluateRoomHistoryTransferAccess({ userId: String(request.requester_user_id), roomId: request.room_id,
      transferKind: 'linked_device', action: 'history', surface: 'e2ee_room_history_transfer_source', queryDb: trx });
    if (access.reason === 'retained_history') {
      const source = await trx.selectFrom('e2ee_devices').select('device_id')
        .where('trust_state', '=', 'trusted').where('user_id', '=', String(request.requester_user_id))
        .where('device_id', 'not in', [...deviceIds, String(request.requester_device_id)]).limit(1).executeTakeFirst();
      return source !== undefined;
    }
  }
  let query = trx.selectFrom('e2ee_room_mls_members as member')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'member.device_id')
    .select('member.device_id')
    .where('member.room_id', '=', request.room_id)
    .where('member.member_state', '=', 'active')
    .where('device.trust_state', '=', 'trusted')
    .where('member.device_id', 'not in', [...deviceIds, String(request.requester_device_id)]);
  if (request.transfer_kind === 'linked_device') query = query.where('device.user_id', '=', String(request.requester_user_id));
  return (await query.limit(1).executeTakeFirst()) !== undefined;
}

export async function settleHistoryTransfersForUntrustedDevicesInTransaction(trx, { deviceIds }) {
  assertAuthorityWriteTransaction(trx);
  if (!Array.isArray(deviceIds) || deviceIds.some(deviceId => typeof deviceId !== 'string')) throw new Error('deviceIds must be an array of strings');
  if (deviceIds.length === 0) return [];
  const requests = await trx.selectFrom('e2ee_history_transfer_requests as request').selectAll('request')
    .where('request.status', 'in', ['pending', 'approved'])
    .where('request.recipient_imported_at', 'is', null)
    .where(eb => eb.or([
      eb('request.requester_device_id', 'in', deviceIds),
      eb.exists(eb.selectFrom('e2ee_history_grants as grant').select('grant.grant_id')
        .whereRef('grant.request_id', '=', 'request.request_id').where('grant.voided_at', 'is', null)
        .where('grant.sender_device_id', 'in', deviceIds))
    ]))
    .orderBy('request.request_id').$call(lockForUpdate).execute();
  const settlements = [];
  for (const request of requests) {
    let outcome;
    if (deviceIds.includes(String(request.requester_device_id))) {
      outcome = { status: 'failed', failureReason: 'E2EE_HISTORY_TRANSFER_REQUESTER_UNTRUSTED' };
    } else {
      const grants = await trx.selectFrom('e2ee_history_grants').selectAll().where('request_id', '=', request.request_id).where('voided_at', 'is', null).execute();
      if (!deviceIds.includes(historyTransferApprovalOwner(grants)) || ownerGrantSetComplete(grants)) continue;
      outcome = await hasTrustedHistoryTransferSource(trx, request, deviceIds)
        ? { status: 'pending' } : { status: 'failed', failureReason: 'E2EE_HISTORY_TRANSFER_SENDER_UNTRUSTED' };
    }
    const row = await settleHistoryTransferRequest(trx, String(request.request_id), outcome);
    settlements.push({ requestId: String(row.request_id), roomId: String(row.room_id), transferKind: row.transfer_kind,
      requesterUserId: String(row.requester_user_id), requesterDeviceId: String(row.requester_device_id), status: row.status });
  }
  return settlements;
}

export async function failRetainedHistoryTransfers({ cutoff }) {
  return await runAuthorityWriteTransaction(async trx => {
    const requests = await trx.selectFrom('e2ee_history_transfer_requests').select('request_id')
      .where('status', '=', 'approved').where('recipient_imported_at', 'is', null).where('expires_at', '<', cutoff)
      .orderBy('request_id').$call(lockForUpdate).execute();
    for (const row of requests) {
      await settleHistoryTransferRequest(trx, String(row.request_id), { status: 'failed', failureReason: 'E2EE_HISTORY_TRANSFER_RETENTION_EXPIRED' });
    }
    const deleted = await trx.deleteFrom('e2ee_history_grants').where('voided_at', 'is not', null).where('created_at', '<', cutoff).executeTakeFirst();
    return { failedRows: requests.length, deletedGrantRows: Number(deleted.numDeletedRows) };
  });
}

function privateRoomMembershipEventId(access) {
  if (access?.policy?.roomIsPrivate !== true) {
    return null;
  }
  const membershipEventId = Number(access.policy.membershipEventId);
  if (!Number.isSafeInteger(membershipEventId) || membershipEventId < 1) {
    throw new Error('private room access requires membershipEventId');
  }
  return membershipEventId;
}

function requireHistoryTransferRangeWithinMembership(access, { startEventId, transferKind, surface }) {
  const membershipEventId = privateRoomMembershipEventId(access);
  if (membershipEventId === null) {
    if (transferKind === 'member_history' && startEventId === null) {
      throw createCodedError(
        'E2EE_HISTORY_RANGE_BEFORE_MEMBERSHIP',
        `${surface} startEventId is required for a member history transfer`
      );
    }
    return null;
  }
  if (startEventId === null || startEventId < membershipEventId) {
    throw createCodedError(
      'E2EE_HISTORY_RANGE_BEFORE_MEMBERSHIP',
      `${surface} startEventId must be within the requester's current membership generation`
    );
  }
  return membershipEventId;
}

function requireTransferKind(value) {
  const transferKind = requireString(value, 'transferKind');
  if (!HISTORY_TRANSFER_KINDS.has(transferKind)) {
    throw new Error('transferKind is not supported');
  }
  return transferKind;
}

function mapHistoryTransferRequesterDeviceRow(row, { serverProfileId }) {
  const deviceId = requireUuid(String(row.device_id), 'requesterDevice.deviceId');
  const userId = requireString(row.user_id, 'requesterDevice.userId');
  const credential = decodePublicDeviceCredential(row.public_credential, `history transfer requester device ${deviceId}`);
  if (
    credential.serverProfileId !== serverProfileId ||
    credential.userId !== userId ||
    credential.deviceId !== deviceId ||
    String(row.active_root_public_key) !== credential.userIdentityPublicKey ||
    Number(row.active_root_generation) !== credential.userIdentityGeneration ||
    String(row.device_label) !== credential.deviceLabel ||
    encodeBase64Url(row.identity_public_key) !== credential.deviceIdentityPublicKey
  ) {
    throw new Error('history transfer requester device credential does not match active identity root');
  }
  return {
    deviceId,
    userId,
    deviceLabel: String(row.device_label),
    identityPublicKey: encodeBase64Url(row.identity_public_key),
    hpkePublicKey: encodeBase64Url(row.hpke_public_key),
    publicCredential: encodeBase64Url(row.public_credential),
    deviceFingerprint: String(row.device_fingerprint),
    trustState: String(row.trust_state),
    userIdentityPublicKey: credential.userIdentityPublicKey,
    userIdentityGeneration: credential.userIdentityGeneration,
    identityEligibility: 'eligible',
    linkedByDeviceId: row.linked_by_device_id === null ? null : String(row.linked_by_device_id),
    linkedAt: row.linked_at === null ? null : isoTimestamp(row.linked_at, 'linked_at'),
    createdAt: row.created_at === null ? null : isoTimestamp(row.created_at, 'created_at'),
    lastSeenAt: row.last_seen_at === null ? null : isoTimestamp(row.last_seen_at, 'last_seen_at')
  };
}

async function listHistoryTransferRequesterDevices(trx, { serverProfileId, requestRows }) {
  const requesterDeviceIds = [...new Set(requestRows.map((row) => requireUuid(String(row.requester_device_id), 'requesterDeviceId')))];
  if (requesterDeviceIds.length === 0) {
    return new Map();
  }
  const rows = await trx
    .selectFrom('e2ee_devices as device')
    .innerJoin('e2ee_user_identity_roots as root', (join) => join
      .onRef('root.user_id', '=', 'device.user_id')
      .on('root.server_profile_id', '=', serverProfileId)
      .on('root.is_active', '=', true))
    .select([
      'device.device_id as device_id',
      'device.user_id as user_id',
      'device.device_label as device_label',
      'device.identity_public_key as identity_public_key',
      'device.hpke_public_key as hpke_public_key',
      'device.public_credential as public_credential',
      'device.device_fingerprint as device_fingerprint',
      'device.trust_state as trust_state',
      'device.linked_by_device_id as linked_by_device_id',
      'device.linked_at as linked_at',
      'device.created_at as created_at',
      'device.last_seen_at as last_seen_at',
      'root.root_public_key as active_root_public_key',
      'root.generation as active_root_generation'
    ])
    .where('device.device_id', 'in', requesterDeviceIds)
    .where('device.public_credential', 'is not', null)
    .where('device.hpke_public_key', 'is not', null)
    .where('device.identity_public_key', 'is not', null)
    .where('device.device_fingerprint', 'is not', null)
    .where('device.trust_state', '=', 'trusted')
    .execute();
  const devicesById = new Map();
  for (const row of rows) {
    const device = mapHistoryTransferRequesterDeviceRow(row, { serverProfileId });
    devicesById.set(device.deviceId, device);
  }
  for (const deviceId of requesterDeviceIds) {
    if (!devicesById.has(deviceId)) {
      throw new Error(`history transfer requester device ${deviceId} is not available`);
    }
  }
  return devicesById;
}

function mapHistoryTransferRequestRow(row, { requesterDevice = undefined } = {}) {
  const request = {
    failureReason: row.failure_reason,
    requestId: String(row.request_id),
    roomId: String(row.room_id),
    transferKind: String(row.transfer_kind),
    requesterUserId: String(row.requester_user_id),
    requesterDeviceId: String(row.requester_device_id),
    approvingDeviceId: row.approving_device_id ?? null,
    storedGrantChunkCount: Number(row.stored_grant_chunk_count ?? 0),
    grantChunkCount: row.grant_chunk_count === undefined || row.grant_chunk_count === null ? null : Number(row.grant_chunk_count),
    recipientKeyHeader: row.recipient_key_header,
    recipientKeySignature: row.recipient_key_signature,
    recipientImportedAt: row.recipient_imported_at === null ? null : isoTimestamp(row.recipient_imported_at, 'recipientImportedAt'),
    startEventId: row.start_event_id === null ? null : Number(row.start_event_id),
    endEventId: row.end_event_id === null ? null : Number(row.end_event_id),
    status: String(row.status),
    createdAt: isoTimestamp(row.created_at, 'historyTransferRequest.createdAt'),
    expiresAt: isoTimestamp(row.expires_at, 'historyTransferRequest.expiresAt'),
    decidedAt: row.decided_at === null ? null : isoTimestamp(row.decided_at, 'historyTransferRequest.decidedAt'),
    decidedByUserId: row.decided_by_user_id === null ? null : String(row.decided_by_user_id)
  };
  if (requesterDevice !== undefined) {
    request.requesterDevice = requesterDevice;
  }
  return request;
}

function mapHistoryGrantRow(row) {
  return {
    grantId: String(row.grant_id),
    requestId: String(row.request_id),
    senderUserId: String(row.sender_user_id),
    senderDeviceId: String(row.sender_device_id),
    recipientDeviceId: String(row.recipient_device_id),
    grantChunkIndex: Number(row.grant_chunk_index),
    grantChunkCount: Number(row.grant_chunk_count),
    ciphertext: encodeBase64Url(row.ciphertext),
    approvalHeader: encodeBase64Url(row.approval_header),
    approvalSignature: encodeBase64Url(row.approval_signature),
    createdAt: isoTimestamp(row.created_at, 'historyTransferChunk.createdAt')
  };
}

export async function createRoomHistoryTransferRequest({ userId, data }) {
  assertDeliveryPersistenceReady();
  requireCurrentHistoryTransferProtocol(data, 'room history transfer request');
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'historyTransferProtocol',
    'transferKind',
    'roomId',
    'requesterDeviceId',
    'startEventId',
    'endEventId',
    'recipientKeyHeader',
    'recipientKeySignature'
  ], 'e2eeCreateRoomHistoryTransferRequest data');
  const transferKind = requireTransferKind(data.transferKind);
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const startEventId = requireNullableSafeInteger(data.startEventId, 'startEventId', { min: 1 });
  const endEventId = requireNullableSafeInteger(data.endEventId, 'endEventId', { min: 1 });
  if (startEventId !== null && endEventId !== null && endEventId < startEventId) {
    throw new Error('endEventId must be greater than or equal to startEventId');
  }
  if (transferKind === 'linked_device' && (startEventId !== null || endEventId !== null)) {
    throw new Error('linked device history range is set by the server');
  }
  const expiresAt = new Date(Date.now() + HISTORY_REQUEST_TTL_MS);
  const row = await runAuthorityWriteTransaction(async (trx) => {
    const access = await requireRoomHistoryTransferAccess({ userId, roomId, transferKind, action: 'history', surface: 'e2ee_room_history_transfer_request', queryDb: trx });
    requireHistoryTransferJoinBoundary(access, {
      transferKind,
      surface: 'room history transfer request'
    });
    const requesterMembershipGeneration = deliveryMembershipGeneration(access);
    const storedStartEventId = transferKind === 'linked_device' ? privateRoomMembershipEventId(access) : startEventId;
    const requesterMembershipEventId = requireHistoryTransferRangeWithinMembership(access, {
      startEventId: storedStartEventId,
      transferKind,
      surface: 'room history transfer request'
    });
    const device = await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room history transfer request'
    });
    const recipientKeyHeader = requireString(data.recipientKeyHeader, 'recipientKeyHeader');
    const recipientKeySignature = requireString(data.recipientKeySignature, 'recipientKeySignature');
    const header = JSON.parse(decodeBase64Url('recipientKeyHeader', recipientKeyHeader).toString('utf8'));
    const fields = ['protocol', 'serverProfileId', 'roomId', 'transferKind', 'requesterDeviceId', 'hpkePublicKey', 'createdAt'];
    if (Object.keys(header).length !== fields.length || fields.some((field) => !Object.hasOwn(header, field))
      || header.protocol !== 'speakeasy-history-transfer-recipient-key-v1' || header.serverProfileId !== base.serverProfileId
      || header.roomId !== roomId || header.transferKind !== transferKind || header.requesterDeviceId !== requesterDeviceId
      || header.hpkePublicKey !== encodeBase64Url(device.hpke_public_key) || !Number.isFinite(Date.parse(header.createdAt))) {
      throw createCodedError('E2EE_HISTORY_TRANSFER_RECIPIENT_KEY_UNVERIFIED', 'History transfer recipient key does not match the requesting device');
    }
    decodeBase64Url('recipientKeySignature', recipientKeySignature);
    let pinnedEndEventId = access.retainedHistoryEndEventId;
    if (access.reason !== 'retained_history') {
      const highWater = await trx.selectFrom('e2ee_group_events').select((eb) => eb.fn.max('event_id').as('eventId')).where('room_id', '=', roomId).executeTakeFirstOrThrow();
      pinnedEndEventId = endEventId === null ? (highWater.eventId === null ? null : Number(highWater.eventId)) : endEventId;
    }
    await requireHistoryTransferDevice(trx, access, { roomId, deviceId: requesterDeviceId });
    const room = await requireRoomConversation(trx, { roomId });
    if (transferKind === 'member_history' && room.history_transfer_enabled !== true && room.history_transfer_enabled !== 1) {
      throw new Error('member history transfer is disabled for this room');
    }
    return await trx
      .insertInto('e2ee_history_transfer_requests')
      .values({
        request_id: crypto.randomUUID(),
        room_id: roomId,
        transfer_kind: transferKind,
        requester_user_id: userId,
        requester_device_id: requesterDeviceId,
        requester_membership_generation: requesterMembershipGeneration,
        requester_membership_event_id: requesterMembershipEventId,
        start_event_id: storedStartEventId,
        end_event_id: pinnedEndEventId,
        recipient_key_header: recipientKeyHeader,
        recipient_key_signature: recipientKeySignature,
        recipient_imported_at: null,
        status: 'pending',
        expires_at: expiresAt,
        decided_at: null,
        decided_by_user_id: null
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  });
  return {
    serverProfileId: base.serverProfileId,
    request: mapHistoryTransferRequestRow(row)
  };
}

export async function listRoomHistoryTransferRequests({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'transferKind',
    'roomId',
    'requesterDeviceId'
  ], 'e2eeListRoomHistoryTransferRequests data');
  const transferKind = requireTransferKind(data.transferKind);
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const ownRequestCutoff = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
  const requests = await db().transaction().execute(async (trx) => {
    const access = await requireRoomHistoryTransferAccess({ userId, roomId, transferKind, action: 'history', surface: 'e2ee_room_history_transfer_list', queryDb: trx });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room history transfer request list',
      forUpdate: false
    });
    await requireHistoryTransferDevice(trx, access, { roomId, deviceId: requesterDeviceId });
        let query = trx
      .selectFrom('e2ee_history_transfer_requests as request')
      .innerJoin('e2ee_devices as requester_device', (join) => join
        .onRef('requester_device.device_id', '=', 'request.requester_device_id')
        .onRef('requester_device.user_id', '=', 'request.requester_user_id')
        .on('requester_device.trust_state', '=', 'trusted'))
      .innerJoin('e2ee_user_identity_roots as requester_root', (join) => join
        .onRef('requester_root.user_id', '=', 'request.requester_user_id')
        .on('requester_root.server_profile_id', '=', base.serverProfileId)
        .on('requester_root.is_active', '=', true))
      .leftJoin(trx.selectFrom('e2ee_history_grants').where('voided_at', 'is', null)
        .select(['request_id', 'sender_device_id as approving_device_id'])
        .select((eb) => [ eb.fn.countAll().as('stored_grant_chunk_count'), eb.fn.max('grant_chunk_count').as('grant_chunk_count')])
        .groupBy(['request_id', 'sender_device_id']).as('progress'), 'progress.request_id', 'request.request_id')
      .selectAll('request')
      .select(['progress.approving_device_id', 'progress.stored_grant_chunk_count', 'progress.grant_chunk_count'])
      .where('request.room_id', '=', roomId)
      .where('request.transfer_kind', '=', transferKind)
      .where((eb) => eb.or([
        eb.and([eb('request.recipient_imported_at', 'is', null), eb('request.expires_at', '>', new Date())]),
        eb.and([eb('request.requester_device_id', '=', requesterDeviceId), eb.or([
          eb('request.created_at', '>', ownRequestCutoff),
          eb('request.decided_at', '>', ownRequestCutoff),
          eb('request.recipient_imported_at', '>', ownRequestCutoff)
        ])]),
        eb.and([eb('request.requester_device_id', '=', requesterDeviceId), eb('request.status', '=', 'approved'), eb('request.recipient_imported_at', 'is', null)]),
        eb.and([eb('request.recipient_imported_at', 'is', null), eb.exists(eb.selectFrom('e2ee_history_grants as owned_grant')
          .select('owned_grant.grant_id')
          .whereRef('owned_grant.request_id', '=', 'request.request_id')
          .where('owned_grant.sender_device_id', '=', requesterDeviceId).where('owned_grant.voided_at', 'is', null))])
      ]))
      .where((eb) => eb.not(eb.and([
        eb.exists(eb.selectFrom('e2ee_history_transfer_requests as successor')
          .select('successor.request_id')
          .whereRef('successor.room_id', '=', 'request.room_id')
          .whereRef('successor.transfer_kind', '=', 'request.transfer_kind')
          .whereRef('successor.requester_device_id', '=', 'request.requester_device_id')
          .whereRef('successor.created_at', '>', 'request.created_at')
          .where('successor.recipient_imported_at', 'is not', null)),
        eb.not(eb.exists(eb.selectFrom('e2ee_group_events as range_event')
          .select('range_event.event_id')
          .whereRef('range_event.room_id', '=', 'request.room_id')
          .where('range_event.event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
          .where((range) => range.or([range('request.start_event_id', 'is', null), range('range_event.event_id', '>=', range.ref('request.start_event_id'))]))
          .where((range) => range.or([range('request.end_event_id', 'is', null), range('range_event.event_id', '<=', range.ref('request.end_event_id'))]))
          .where((carried) => carried.not(carried.exists(carried.selectFrom('e2ee_history_transfer_imported_events as carried_event')
            .innerJoin('e2ee_history_transfer_requests as carrier', 'carrier.request_id', 'carried_event.request_id')
            .select('carried_event.event_id')
            .whereRef('carried_event.event_id', '=', 'range_event.event_id')
            .whereRef('carrier.room_id', '=', 'request.room_id')
            .whereRef('carrier.transfer_kind', '=', 'request.transfer_kind')
            .whereRef('carrier.requester_device_id', '=', 'request.requester_device_id')
            .whereRef('carrier.created_at', '>', 'request.created_at'))))))
      ])))
      .orderBy('request.created_at', 'asc');
    if (access.policy?.roomIsPrivate === true) {
      query = query.innerJoin('private_room_members as requester_member', (join) => join
        .onRef('requester_member.room_id', '=', 'request.room_id')
        .onRef('requester_member.user_id', '=', 'request.requester_user_id')
        .on('requester_member.membership_lifecycle_state', '=', 'active')
        .onRef('requester_member.membership_generation', '=', 'request.requester_membership_generation'));
    }
    if (transferKind === 'linked_device') {
      query = query.where('request.requester_user_id', '=', userId);
    }
    const rows = access.policy?.roomIsPrivate === true
      ? await withOperationProtectedTableScope({
        reason: 'e2eeDeliveryDb.listRoomHistoryTransferRequests.requesterMembershipGeneration',
        tables: ['private_room_members'],
        actions: ['select']
      }, () => query.execute())
      : await query.execute();
    const devicesById = await listHistoryTransferRequesterDevices(trx, {
      serverProfileId: base.serverProfileId,
      requestRows: rows
    });
    return rows.map((row) => {
      const request = mapHistoryTransferRequestRow(row);
      return {
        ...request,
        requesterDevice: devicesById.get(request.requesterDeviceId)
      };
    });
  });
  return {
    serverProfileId: base.serverProfileId,
    transferKind,
    roomId,
    requesterDeviceId,
    requests
  };
}

export async function submitRoomHistoryTransferGrant({ userId, data }) {
  assertDeliveryPersistenceReady();
  requireCurrentHistoryTransferProtocol(data, 'room history transfer grant');
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'historyTransferProtocol',
    'requestId',
    'transferKind',
    'roomId',
    'senderDeviceId',
    'recipientDeviceId',
    'grantCiphertext',
    'grantChunkIndex',
    'grantChunkCount',
    'approvalHeader',
    'approvalSignature'
  ], 'e2eeSubmitRoomHistoryTransferGrant data');
  const requestId = requireUuid(data.requestId, 'requestId');
  const transferKind = requireTransferKind(data.transferKind);
  const roomId = requireUuid(data.roomId, 'roomId');
  const senderDeviceId = requireUuid(data.senderDeviceId, 'senderDeviceId');
  const recipientDeviceId = requireUuid(data.recipientDeviceId, 'recipientDeviceId');
  const grantCiphertext = decodeBase64Url('grantCiphertext', data.grantCiphertext);
  if (grantCiphertext.length > HISTORY_TRANSFER_MAX_CHUNK_CIPHERTEXT_BYTES) {
    throw new Error('grantCiphertext exceeds the maximum history transfer chunk size');
  }
  const grantChunkIndex = requireSafeInteger(data.grantChunkIndex, 'grantChunkIndex', {
    max: HISTORY_TRANSFER_MAX_TOTAL_CHUNK_COUNT - 1
  });
  const grantChunkCount = requireSafeInteger(data.grantChunkCount, 'grantChunkCount', {
    min: grantChunkIndex + 1,
    max: HISTORY_TRANSFER_MAX_TOTAL_CHUNK_COUNT
  });
  // relayed verbatim so the recipient can verify over the signed bytes.
  const approvalHeader = decodeBase64Url('approvalHeader', data.approvalHeader);
  const approvalSignature = decodeBase64Url('approvalSignature', data.approvalSignature);
  const submittedHeader = JSON.parse(Buffer.from(approvalHeader).toString('utf8'));
  if (submittedHeader?.transferProtocol !== HISTORY_TRANSFER_PROTOCOL || typeof submittedHeader.snapshotDigest !== 'string'
    || submittedHeader.chunkIndex !== grantChunkIndex || submittedHeader.chunkCount !== grantChunkCount) {
    throw createCodedError(
      'E2EE_HISTORY_TRANSFER_PROTOCOL_UNSUPPORTED',
      'room history transfer grant: the signed grant header does not match the current history transfer version. Update Speakeasy on this device, then try the transfer again.'
    );
  }
  const row = await runAuthorityWriteTransaction(async (trx) => {
    const senderAccess = await requireRoomHistoryTransferAccess({
      userId,
      roomId,
      transferKind,
      action: transferKind === 'member_history' ? 'manage' : 'history',
      surface: 'e2ee_room_history_transfer_grant',
      queryDb: trx
    });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: senderDeviceId,
      purpose: 'room history transfer grant'
    });
    await requireHistoryTransferDevice(trx, senderAccess, { roomId, deviceId: senderDeviceId });
    const request = await trx
      .selectFrom('e2ee_history_transfer_requests')
      .selectAll()
      .where('request_id', '=', requestId)
      .where('room_id', '=', roomId)
      .where('transfer_kind', '=', transferKind)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!request) {
      throw new Error('room history transfer request was not found');
    }
    if (String(request.requester_device_id) !== recipientDeviceId) {
      throw new Error('recipientDeviceId must match the requesting device');
    }
    const requestExpired = normalizeDate(request.expires_at, 'historyTransferRequest.expiresAt').getTime() <= Date.now();
    if (request.status === 'expired') throw createCodedError('E2EE_HISTORY_TRANSFER_REQUEST_EXPIRED', 'History transfer request expired before approval');
    if (request.status === 'failed') throw createCodedError(request.failure_reason, HISTORY_TRANSFER_FAILURE_MESSAGES[request.failure_reason]);
    if (request.status !== 'pending' && request.status !== 'approved') {
      throw new Error('room history transfer request is not grantable');
    }
    const requesterAccess = await requireRoomHistoryTransferAccess({
      userId: String(request.requester_user_id),
      roomId,
      transferKind,
      action: 'history',
      surface: 'e2ee_room_history_transfer_requester_current',
      queryDb: trx
    });
    requireRetainedHistoryTransferRange(requesterAccess, request);
    requireHistoryTransferJoinBoundary(requesterAccess, {
      transferKind,
      surface: 'room history transfer grant'
    });
    const requesterMembershipGeneration = requireCurrentPrivateRoomMembershipGeneration(
      requesterAccess,
      request.requester_membership_generation,
      'room history transfer request'
    );
    requireHistoryTransferRangeWithinMembership(requesterAccess, {
      startEventId: request.start_event_id === null ? null : Number(request.start_event_id),
      transferKind,
      surface: 'room history transfer grant'
    });
    // the recipient device must still be trusted and still hold an
    // active MLS leaf at grant time — mirrors the sender-side pair above. The
    // recipient belongs to the REQUESTER's account, not the approver's.
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId: String(request.requester_user_id),
      deviceId: recipientDeviceId,
      purpose: 'room history transfer grant recipient'
    });
    await requireHistoryTransferDevice(trx, requesterAccess, { roomId, deviceId: recipientDeviceId });
    const senderMembershipGeneration = deliveryMembershipGeneration(senderAccess);
    if (transferKind === 'linked_device' && String(request.requester_user_id) !== userId) {
      throw new Error('linked device history grants require the same account');
    }
    if (transferKind === 'member_history') {
      const { can } = createPermissionChecker({ cacheMode: 'isolated', queryDb: trx });
      if (!(await can(userId, 'e2ee.recovery.grant'))) {
        return { status: 'permission-denied' };
      }
    }
    const storedGrants = await trx
      .selectFrom('e2ee_history_grants').where('voided_at', 'is', null)
      .selectAll()
      .where('request_id', '=', requestId)
      .execute();
    let decision;
    try {
      decision = decideHistoryGrantSubmission({
      storedGrants,
      senderDeviceId,
      grantChunkIndex,
      grantChunkCount,
      snapshotDigest: submittedHeader.snapshotDigest,
      requestExpired
      });
    } catch (error) {
      if (error.code !== 'E2EE_HISTORY_TRANSFER_SNAPSHOT_CONFLICT') throw error;
      if (!ownerGrantSetComplete(storedGrants)) await settleHistoryTransferRequest(trx, requestId, { status: 'failed', failureReason: error.code });
      return { refusal: { code: error.code, message: error.message } };
    }
    if (decision.action === 'existing') {
      return decision.grant;
    }
    // the sweep sits after every gate that can throw, so it always
    // commits with the grant — sibling requests of this room that ran out their
    // TTL settle here instead of accumulating as forever-pending rows.
    await expireStaleHistoryTransferRequests(trx, { roomId });
    const grant = await trx
      .insertInto('e2ee_history_grants')
      .values({
        grant_id: crypto.randomUUID(),
        request_id: requestId,
        sender_user_id: userId,
        sender_device_id: senderDeviceId,
        sender_membership_generation: senderMembershipGeneration,
        recipient_device_id: recipientDeviceId,
        recipient_membership_generation: requesterMembershipGeneration,
        grant_chunk_index: grantChunkIndex,
        grant_chunk_count: grantChunkCount,
        ciphertext: grantCiphertext,
        approval_header: approvalHeader,
        approval_signature: approvalSignature
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('e2ee_history_transfer_requests')
      .set({ status: 'approved', decided_at: new Date(), decided_by_user_id: userId })
      .where('request_id', '=', requestId)
      .execute();
    return grant;
  });
  if (row.status === 'permission-denied') return row;
  if (row.refusal) throw createCodedError(row.refusal.code, row.refusal.message);
  return {
    serverProfileId: base.serverProfileId,
    grant: mapHistoryGrantRow(row)
  };
}

export async function getRoomHistoryTransferGrants({ userId, data }) {
  assertDeliveryPersistenceReady();
  requireCurrentHistoryTransferProtocol(data, 'room history transfer grant fetch');
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'historyTransferProtocol',
    'requestId',
    'roomId',
    'transferKind',
    'recipientDeviceId',
    'fromChunkIndex'
  ], 'e2eeGetRoomHistoryTransferGrants data');
  const requestId = requireUuid(data.requestId, 'requestId');
  const roomId = requireUuid(data.roomId, 'roomId');
  const transferKind = requireTransferKind(data.transferKind);
  const recipientDeviceId = requireUuid(data.recipientDeviceId, 'recipientDeviceId');
  const fromChunkIndex = requireSafeInteger(data.fromChunkIndex, 'fromChunkIndex', {
    max: HISTORY_TRANSFER_MAX_TOTAL_CHUNK_COUNT - 1
  });
  const result = await db().transaction().execute(async (trx) => {
    const access = await requireRoomHistoryTransferAccess({ userId, roomId, transferKind, action: 'history', surface: 'e2ee_room_history_transfer_grants', queryDb: trx });
    requireHistoryTransferJoinBoundary(access, {
      transferKind,
      surface: 'room history transfer grant fetch'
    });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: recipientDeviceId,
      purpose: 'room history transfer grant fetch',
      forUpdate: false
    });
    await requireHistoryTransferDevice(trx, access, { roomId, deviceId: recipientDeviceId });
    if (access.reason === 'retained_history') {
      const request = await trx.selectFrom('e2ee_history_transfer_requests').selectAll()
        .where('request_id', '=', requestId).where('room_id', '=', roomId).where('transfer_kind', '=', transferKind)
        .where('requester_user_id', '=', userId).executeTakeFirstOrThrow();
      requireRetainedHistoryTransferRange(access, request);
    }
    // Return chunks for a single transfer request and approving device.
    let query = trx
      .selectFrom('e2ee_history_grants as grant').where('grant.voided_at', 'is', null)
      .innerJoin('e2ee_history_transfer_requests as request', 'request.request_id', 'grant.request_id')
      .selectAll('grant')
      .where('grant.request_id', '=', requestId)
      .where('request.request_id', '=', requestId)
      .where('grant.recipient_device_id', '=', recipientDeviceId)
      .where('request.requester_user_id', '=', userId)
      .where('request.room_id', '=', roomId)
      .where('request.transfer_kind', '=', transferKind);
    const membershipGeneration = deliveryMembershipGeneration(access);
    if (membershipGeneration !== null) {
      query = query
        .where('request.requester_membership_generation', '=', membershipGeneration)
        .where('grant.recipient_membership_generation', '=', membershipGeneration);
    }
    const firstGrants = await query
      .orderBy('grant.created_at', 'asc')
      .orderBy('grant.grant_chunk_index', 'asc')
      .limit(1)
      .execute();
    const owner = historyTransferApprovalOwner(firstGrants);
    if (owner === null) {
      return { rows: [], senderAuthority: null };
    }
    const sender = await trx.selectFrom('e2ee_devices')
      .select(['device_id', 'user_id', 'identity_public_key', 'trust_state'])
      .where('device_id', '=', owner)
      .executeTakeFirstOrThrow();
    const certificate = await trx.selectFrom('e2ee_root_delegation_certificates')
      .selectAll()
      .where('subject_device_id', '=', owner)
      .where('subject_device_public_key', '=', encodeBase64Url(sender.identity_public_key))
      .where('issued_at', '<=', isoTimestamp(firstGrants[0].created_at, 'historyGrant.createdAt'))
      .orderBy('root_generation', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('certificate_hash', 'asc')
      .limit(1)
      .executeTakeFirstOrThrow();
    if (sender.trust_state === 'revoked' && certificate.revoked_at === null) {
      throw new Error('revoked history sender has no certificate revocation time');
    }
    const certificateChain = [];
    const seen = new Set();
    let current = certificate;
    while (current !== null) {
      if (seen.has(current.certificate_hash)) throw new Error('History signer certificate chain contains a cycle');
      seen.add(current.certificate_hash);
      certificateChain.unshift({
        signedCertificate: typeof current.certificate_json === 'string' ? JSON.parse(current.certificate_json) : current.certificate_json,
        revokedAt: current.revoked_at === null ? null : isoTimestamp(current.revoked_at, 'historySignerCertificate.revokedAt')
      });
      current = current.issuer_certificate_hash === null ? null : await trx.selectFrom('e2ee_root_delegation_certificates').selectAll().where('certificate_hash', '=', current.issuer_certificate_hash).executeTakeFirstOrThrow();
    }
    const senderAuthority = {
      userId: String(sender.user_id),
      certificateChain,
      deviceId: String(sender.device_id),
      deviceSigningPublicKey: encodeBase64Url(sender.identity_public_key),
      revokedAt: certificate.revoked_at === null ? null : isoTimestamp(certificate.revoked_at, 'historyTransferSender.revokedAt')
    };
    const rows = await query
      .where('grant.sender_device_id', '=', owner)
      .where('grant.grant_chunk_index', '>=', fromChunkIndex)
      .orderBy('grant.grant_chunk_index', 'asc')
      .limit(HISTORY_TRANSFER_MAX_CHUNK_COUNT)
      .execute();
    return { rows, senderAuthority };
  });
  return {
    serverProfileId: base.serverProfileId,
    requestId,
    roomId,
    transferKind,
    recipientDeviceId,
    senderAuthority: result.senderAuthority,
    grants: result.rows.map(mapHistoryGrantRow)
  };
}

export async function rejectRoomHistoryTransferRequest({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'requestId',
    'transferKind',
    'roomId',
    'deciderDeviceId',
    'failureReason'
  ], 'e2eeRejectRoomHistoryTransferRequest data');
  const requestId = requireUuid(data.requestId, 'requestId');
  const transferKind = requireTransferKind(data.transferKind);
  const roomId = requireUuid(data.roomId, 'roomId');
  const deciderDeviceId = requireUuid(data.deciderDeviceId, 'deciderDeviceId');
  const failureReason = data.failureReason;
  if (failureReason !== null && !HISTORY_TRANSFER_SOURCE_REFUSAL_REASONS.includes(failureReason)) throw new Error('failureReason is not a history transfer source refusal');
  const row = await runAuthorityWriteTransaction(async (trx) => {
    const access = await requireRoomHistoryTransferAccess({
      userId,
      roomId,
      transferKind,
      action: transferKind === 'member_history' ? 'manage' : 'history',
      surface: 'e2ee_room_history_transfer_reject',
      queryDb: trx
    });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: deciderDeviceId,
      purpose: 'room history transfer rejection'
    });
    await requireHistoryTransferDevice(trx, access, { roomId, deviceId: deciderDeviceId });
    const request = await trx
      .selectFrom('e2ee_history_transfer_requests')
      .selectAll()
      .where('request_id', '=', requestId)
      .where('room_id', '=', roomId)
      .where('transfer_kind', '=', transferKind)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!request) {
      throw new Error('room history transfer request was not found');
    }
    // same read-only expiry gate as the grant path; the settling write
    // is the committed sweep below.
    if (normalizeDate(request.expires_at, 'historyTransferRequest.expiresAt').getTime() <= Date.now()) {
      throw createCodedError(
        'E2EE_HISTORY_TRANSFER_REQUEST_EXPIRED',
        'room history transfer request is expired'
      );
    }
    if (request.status !== 'pending') {
      throw new Error('room history transfer request is not pending');
    }
    const requesterAccess = await requireRoomHistoryTransferAccess({
      userId: String(request.requester_user_id),
      roomId,
      transferKind,
      action: 'history',
      surface: 'e2ee_room_history_transfer_reject_requester_current',
      queryDb: trx
    });
    requireRetainedHistoryTransferRange(requesterAccess, request);
    requireHistoryTransferJoinBoundary(requesterAccess, {
      transferKind,
      surface: 'room history transfer request rejection'
    });
    requireCurrentPrivateRoomMembershipGeneration(
      requesterAccess,
      request.requester_membership_generation,
      'room history transfer request rejection'
    );
    await expireStaleHistoryTransferRequests(trx, { roomId });
    if (failureReason !== null) return await settleHistoryTransferRequest(trx, requestId, { status: 'failed', failureReason });
    const rejected = await trx
      .updateTable('e2ee_history_transfer_requests')
      .set({
        status: 'rejected',
        decided_at: new Date(),
        decided_by_user_id: userId
      })
      .where('request_id', '=', requestId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return rejected;
  });
  return {
    serverProfileId: base.serverProfileId,
    request: mapHistoryTransferRequestRow(row)
  };
}

function requireImportedEventIds(value) {
  if (!Array.isArray(value)) throw new Error('importedEventIds must be an array');
  return value.map((eventId, index) => {
    const id = requireSafeInteger(eventId, 'importedEventIds[]', { min: 1 });
    if (index > 0 && id <= value[index - 1]) throw new Error('importedEventIds must be strictly ascending');
    return id;
  });
}

async function recordImportedHistoryTransferEvents(trx, request, importedEventIds) {
  const grants = await trx.selectFrom('e2ee_history_grants').where('voided_at', 'is', null)
    .select(['sender_device_id', 'created_at', 'grant_chunk_index', 'approval_header'])
    .where('request_id', '=', request.request_id)
    .where('recipient_device_id', '=', request.requester_device_id)
    .execute();
  const approver = historyTransferApprovalOwner(grants);
  const headers = grants.filter((grant) => String(grant.sender_device_id) === approver)
    .map((grant) => JSON.parse(Buffer.from(grant.approval_header).toString('utf8')));
  const digest = crypto.createHash('sha256').update(JSON.stringify(importedEventIds)).digest('base64url');
  if (headers.length === 0 || headers.some((header) => header.applicationEventIdsDigest !== digest || header.applicationEventCount !== importedEventIds.length)) {
    throw createCodedError('E2EE_HISTORY_TRANSFER_INTEGRITY_FAILED', 'History transfer import completion does not match the approved transfer');
  }
  for (let offset = 0; offset < importedEventIds.length; offset += IMPORTED_EVENT_BATCH_SIZE) {
    let retained = trx.selectFrom('e2ee_group_events')
      .select('event_id')
      .where('room_id', '=', request.room_id)
      .where('event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
      .where('event_id', 'in', importedEventIds.slice(offset, offset + IMPORTED_EVENT_BATCH_SIZE));
    if (request.start_event_id !== null) retained = retained.where('event_id', '>=', request.start_event_id);
    if (request.end_event_id !== null) retained = retained.where('event_id', '<=', request.end_event_id);
    const rows = await retained.execute();
    if (rows.length > 0) {
      await trx.insertInto('e2ee_history_transfer_imported_events')
        .values(rows.map((row) => ({ request_id: request.request_id, event_id: Number(row.event_id) })))
        .execute();
    }
  }
}

export async function completeRoomHistoryTransferImport({ userId, data }) {
  assertDeliveryPersistenceReady();
  requireCurrentHistoryTransferProtocol(data, 'history transfer import completion');
  const base = await normalizeBaseContract(data, [...BASE_CONTRACT_FIELDS, 'historyTransferProtocol', 'requestId', 'transferKind', 'roomId', 'recipientDeviceId', 'importedEventIds'], 'e2eeCompleteRoomHistoryTransferImport data');
  const requestId = requireUuid(data.requestId, 'requestId');
  const roomId = requireUuid(data.roomId, 'roomId');
  const recipientDeviceId = requireUuid(data.recipientDeviceId, 'recipientDeviceId');
  const transferKind = requireTransferKind(data.transferKind);
  const importedEventIds = requireImportedEventIds(data.importedEventIds);
  const row = await runAuthorityWriteTransaction(async (trx) => {
    const access = await requireRoomHistoryTransferAccess({ userId, roomId, transferKind, action: 'history', surface: 'e2ee_room_history_transfer_complete', queryDb: trx });
    await requireTrustedDevice(trx, { serverProfileId: base.serverProfileId, userId, deviceId: recipientDeviceId, purpose: 'history transfer import completion' });
    const request = await trx.selectFrom('e2ee_history_transfer_requests').selectAll().where('request_id', '=', requestId).where('room_id', '=', roomId).where('transfer_kind', '=', transferKind).$call(lockForUpdate).executeTakeFirstOrThrow();
    requireRetainedHistoryTransferRange(access, request);
    if (request.status === 'failed') throw createCodedError(request.failure_reason, HISTORY_TRANSFER_FAILURE_MESSAGES[request.failure_reason]);
    if (String(request.requester_user_id) !== userId || String(request.requester_device_id) !== recipientDeviceId || request.status !== 'approved') {
      throw createCodedError('E2EE_HISTORY_TRANSFER_RECIPIENT_MISMATCH', 'History transfer import completion requires the approved recipient');
    }
    if (request.recipient_imported_at !== null) return request;
    await recordImportedHistoryTransferEvents(trx, request, importedEventIds);
    return await trx.updateTable('e2ee_history_transfer_requests').set({ recipient_imported_at: new Date() }).where('request_id', '=', requestId).returningAll().executeTakeFirstOrThrow();
  });
  return { serverProfileId: base.serverProfileId, requestId, roomId, recipientImportedAt: isoTimestamp(row.recipient_imported_at, 'recipientImportedAt') };
}

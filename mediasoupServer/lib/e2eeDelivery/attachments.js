import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../../shared/roomUploadChunkContract.mjs';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES, ATTACHMENT_COMPLETION_REFUSAL_CODES, SETTLED_COMMIT_REFUSAL_CODES, CONVERSATION_ACCESS_DENIED_CODE, UNRESOLVABLE_COMMIT_CODES, APP_EVENT_RESERVATION_NOT_FOUND_CODE, ROOM_MUTATION_TARGET_NOT_FOUND_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { evaluateRoomUploadPolicy, getRoomAttachmentMaxPlaintextBytes } from '../roomAttachmentPolicy.js';
import { requireRoomAccess, requireRoomMailboxReadAccess, readRoomMailboxTarget } from '../conversationAccessService.js';
import {
  assertEncryptedAttachmentDownloadProof,
  ENCRYPTED_ATTACHMENT_DOWNLOAD_TICKET_TTL_MS
} from './attachmentDownloadProof.js';
import {
  assertExactObject,
  BASE_CONTRACT_FIELDS,
  decodeApplicationAuthenticatedData,
  decodeBase64Url,
  encodeBase64Url,
  deliveryMembershipGeneration,
  requireBase64Url,
  requireCurrentPrivateRoomMembershipGeneration,
  requireNullableSafeInteger,
  requireNullableString,
  requireNullableUuid,
  requireSafeInteger,
  requireString,
  requireUuid,
  SEND_APPLICATION_EVENT_FIELDS
} from './contracts.js';
import {
  encryptedRoomEventAvailableFanout,
  loadCommittedApplicationEventReplay,
  requireRoomConversation,
  requireTrustedDevice,
  storeRoomEventInTransaction,
  settleRefusedApplicationEventReservation
} from './mlsLifecycleKernel.js';
import {
  normalizeBaseContract,
  requireServerProfileIdMatches
} from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  createCodedError,
  lockForUpdate,
  runAuthorityWriteTransaction,
  toJsonColumn
} from './transactionInfra.js';
import { db } from '../kyselyDb.js';
import { isoTimestamp, normalizeDate } from '../serverDateTime.js';
import { getServerProfileId } from '../e2eeServerProfileDb.js';
import crypto from 'crypto';
import Logger from '../Logger.js';
import { ROOM_UPLOAD_CHUNK_BYTES } from '../../../shared/roomDtoContract.mjs';
import { createStagingBlob, appendChunk, linkBlobInTransaction, deleteBlob, releaseStagingBlob } from '../fileBlobStore.js';
import { UPLOAD_DESTINATIONS, uploadStorageAdmission, mapStorageFailure } from '../uploads/uploadStorageAdmission.js';
import { getRuntimeConfigValue } from '../runtimeConfig.js';
const logger = new Logger('attachmentUpload');

const ENCRYPTED_ATTACHMENT_EVENT_FIELDS = SEND_APPLICATION_EVENT_FIELDS;
const uploadSessions = new Map();
const retiringUploads = new Map();
export const ENCRYPTED_ATTACHMENT_UPLOAD_SESSION_POLICY = Object.freeze({
  ttlMs: 180_000,
  maxPerDevice: 4,
  maxPerUser: 16,
  maxGlobal: 64
});

function removeUploadSession(uploadId) {
  const session = uploadSessions.get(uploadId);
  if (!session) {
    return null;
  }
  clearTimeout(session.expiryTimer);
  if (session.socket !== null) {
    if (session.socket.pendingEncryptedUploadId === session.uploadId) delete session.socket.pendingEncryptedUploadId;
    if (session.socket.activeEncryptedUploadSessionId === session.uploadId) delete session.socket.activeEncryptedUploadSessionId;
    session.socket = null;
  }
  uploadSessions.delete(uploadId);
  return session;
}

function retireUploadSession(uploadId) {
  if (retiringUploads.has(uploadId)) return retiringUploads.get(uploadId);
  const session = removeUploadSession(uploadId);
  if (!session) return Promise.resolve(false);
  const retirement = (async () => {
    await session.work;
    try {
      if (!session.adopted) await deleteBlob(session.blobId);
      else releaseStagingBlob(session.blobId);
    } finally {
      releaseStagingBlob(session.blobId);
      session.reservation.release();
    }
    return true;
  })();
  retiringUploads.set(uploadId, retirement);
  void retirement.then(() => retiringUploads.delete(uploadId), () => retiringUploads.delete(uploadId));
  return retirement;
}

function expireUploadSession(uploadId) {
  void retireUploadSession(uploadId).catch(error => logger.error('Failed to retire encrypted upload', error));
}

function getUploadSession(uploadId, userId) {
  const normalizedUploadId = requireUuid(uploadId, 'uploadId');
  const normalizedUserId = requireString(userId, 'userId');
  const session = uploadSessions.get(normalizedUploadId);
  if (session && session.expiresAt <= Date.now()) {
    expireUploadSession(normalizedUploadId);
  }
  if (!session || session.expiresAt <= Date.now() || session.userId !== normalizedUserId) {
    throw createCodedError(ATTACHMENT_UPLOAD_REFUSAL_CODES.sessionMissing, 'Encrypted attachment upload session was not found');
  }
  return session;
}

export function bindEncryptedFileUploadSession({ userId, uploadId, socket }) {
  const session = getUploadSession(uploadId, userId);
  session.socket = socket;
  socket.pendingEncryptedUploadId = session.uploadId;
  socket.activeEncryptedUploadSessionId = session.uploadId;
}

export function assertEncryptedAttachmentUploadSessionAdmission(sessions, session, now = Date.now()) {
  const activeSessions = sessions.filter((entry) => entry.expiresAt > now);
  const perDevice = activeSessions.filter((entry) => entry.uploaderDeviceId === session.uploaderDeviceId);
  const perUser = activeSessions.filter((entry) => entry.userId === session.userId);
  const policy = ENCRYPTED_ATTACHMENT_UPLOAD_SESSION_POLICY;
  if (
    perDevice.length >= policy.maxPerDevice
    || perUser.length >= policy.maxPerUser
    || activeSessions.length >= policy.maxGlobal
  ) {
    throw createCodedError('E2EE_ATTACHMENT_UPLOAD_SESSION_LIMIT', 'encrypted attachment upload session capacity is exhausted');
  }
}

export async function releaseEncryptedAttachmentUploadSessionAfterCommit(commit, release) {
  const result = await commit();
  await release();
  return result;
}

function refreshUploadSessionExpiry(session) {
  if (session.expiryTimer !== null) clearTimeout(session.expiryTimer);
  session.expiresAt = Date.now() + ENCRYPTED_ATTACHMENT_UPLOAD_SESSION_POLICY.ttlMs;
  session.expiryTimer = setTimeout(() => expireUploadSession(session.uploadId), ENCRYPTED_ATTACHMENT_UPLOAD_SESSION_POLICY.ttlMs);
  session.expiryTimer.unref?.();
}

function reserveUploadSession(session) {
  for (const [uploadId, entry] of uploadSessions.entries()) {
    if (entry.expiresAt <= Date.now()) {
      expireUploadSession(uploadId);
    }
  }
  const sessions = [...uploadSessions.values()];
  assertEncryptedAttachmentUploadSessionAdmission(sessions, session);
  refreshUploadSessionExpiry(session);
  uploadSessions.set(session.uploadId, session);
}

function normalizeEncryptedAttachmentEvent(value, { base, userId, roomId, senderDeviceId, visibleEventType }) {
  assertExactObject(value, ENCRYPTED_ATTACHMENT_EVENT_FIELDS, 'encryptedAttachmentEvent');
  const eventKind = requireString(value.eventKind, 'encryptedAttachmentEvent.eventKind');
  if (eventKind !== 'application') {
    throw new Error('encryptedAttachmentEvent.eventKind must be application');
  }
  if (requireNullableString(value.visibleEventType, 'encryptedAttachmentEvent.visibleEventType') !== visibleEventType) {
    throw new Error('encryptedAttachmentEvent.visibleEventType does not match');
  }
  const visibleTargetEventId = requireNullableSafeInteger(
    value.visibleTargetEventId,
    'encryptedAttachmentEvent.visibleTargetEventId'
  );
  if (visibleTargetEventId === null) {
    throw new Error('encryptedAttachmentEvent.visibleTargetEventId is required');
  }
  const visibleTargetAttachmentId = requireNullableUuid(
    value.visibleTargetAttachmentId,
    'encryptedAttachmentEvent.visibleTargetAttachmentId'
  );
  if (visibleTargetAttachmentId === null) {
    throw new Error('encryptedAttachmentEvent.visibleTargetAttachmentId is required');
  }
  const reservationId = requireUuid(value.reservationId, 'encryptedAttachmentEvent.reservationId');
  const clientEventId = requireUuid(value.clientEventId, 'encryptedAttachmentEvent.clientEventId');
  const mlsGroupIdText = requireBase64Url(value.mlsGroupId, 'encryptedAttachmentEvent.mlsGroupId');
  const groupSequence = requireSafeInteger(value.groupSequence, 'encryptedAttachmentEvent.groupSequence', { min: 1 });
  const epoch = requireSafeInteger(value.epoch, 'encryptedAttachmentEvent.epoch');
  const normalizedSenderDeviceId = requireUuid(value.senderDeviceId, 'encryptedAttachmentEvent.senderDeviceId');
  if (normalizedSenderDeviceId !== senderDeviceId) {
    throw new Error('encryptedAttachmentEvent.senderDeviceId does not match');
  }
  const normalizedRoomId = requireUuid(value.roomId, 'encryptedAttachmentEvent.roomId');
  if (normalizedRoomId !== roomId) {
    throw new Error('encryptedAttachmentEvent.roomId does not match');
  }
  const aad = decodeApplicationAuthenticatedData(value.authenticatedData, {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    groupSequence,
    epoch,
    eventKind,
    senderUserId: userId,
    senderDeviceId,
    clientEventId,
    visibleEventType,
    visibleTargetEventId,
    visibleTargetAttachmentId,
  });
  return {
    roomId,
    mlsGroupId: decodeBase64Url('encryptedAttachmentEvent.mlsGroupId', mlsGroupIdText),
    mlsGroupIdText,
    groupSequence,
    epoch,
    eventKind,
    visibleEventType,
    visibleTargetEventId,
    visibleTargetAttachmentId,
    senderDeviceId,
    recipientDeviceId: requireNullableUuid(value.recipientDeviceId, 'encryptedAttachmentEvent.recipientDeviceId'),
    clientEventId,
    reservationId,
    mlsMessage: decodeBase64Url('encryptedAttachmentEvent.mlsMessage', value.mlsMessage),
    authenticatedData: aad
  };
}

export async function initEncryptedRoomFileUpload({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'roomId',
    'attachmentId',
    'uploaderDeviceId',
    'ciphertextSize'
  ], 'e2eeInitEncryptedRoomFileUpload data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const attachmentId = requireUuid(data.attachmentId, 'attachmentId');
  const uploaderDeviceId = requireUuid(data.uploaderDeviceId, 'uploaderDeviceId');
  const ciphertextSize = requireSafeInteger(data.ciphertextSize, 'ciphertextSize', { min: 1 });
  const serverMaxPlaintextBytes = await getRoomAttachmentMaxPlaintextBytes();
  let membershipGeneration = null;
  await db().transaction().execute(async (trx) => {
    const access = await requireRoomAccess({ userId, roomId, action: 'upload', surface: 'e2ee_room_file_upload', queryDb: trx });
    membershipGeneration = deliveryMembershipGeneration(access);
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: uploaderDeviceId,
      purpose: 'encrypted room file upload'
    });
    const room = await requireRoomConversation(trx, { roomId });
    const uploadPolicy = evaluateRoomUploadPolicy(room, { byteSize: ciphertextSize, kind: 'encrypted', serverMaxPlaintextBytes });
    if (uploadPolicy === 'disabled') {
      throw createCodedError(ATTACHMENT_UPLOAD_REFUSAL_CODES.disabled, 'encrypted room file upload is disabled');
    }
    if (uploadPolicy === 'too_large') {
      throw createCodedError(ATTACHMENT_UPLOAD_REFUSAL_CODES.tooLarge, 'encrypted room attachment exceeds max_file_size');
    }
    const existing = await trx
      .selectFrom('e2ee_file_attachments')
      .select(['attachment_client_id'])
      .where('room_id', '=', roomId)
      .where('attachment_client_id', '=', attachmentId)
      .executeTakeFirst();
    if (existing) {
      throw createCodedError('E2EE_ATTACHMENT_ALREADY_EXISTS', 'attachmentId already exists');
    }
  });
  const uploadId = crypto.randomUUID();
  const reservation = await uploadStorageAdmission.reserve({ declaredBytes: ciphertextSize, destination: UPLOAD_DESTINATIONS.databaseChunks });
  let blobId = null;
  try {
    blobId = await createStagingBlob({ byteSize: ciphertextSize, chunkCount: Math.ceil(ciphertextSize / ROOM_UPLOAD_CHUNK_BYTES) });
    reserveUploadSession({
    uploadId,
    userId: requireString(userId, 'userId'),
    base,
    roomId,
    attachmentId,
    uploaderDeviceId,
    ciphertextSize,
    ciphertextSha256: null,
    hash: crypto.createHash('sha256'),
    nextChunkIndex: 0,
    writtenBytes: 0,
    membershipGeneration,
    socket: null,
    blobId,
    reservation,
    stored: false,
    adopted: false,
    work: Promise.resolve(),
    expiresAt: null,
    expiryTimer: null
    });
  } catch (error) {
    try { if (blobId !== null) await deleteBlob(blobId); } finally { reservation.release(); }
    throw error;
  }
  return {
    serverProfileId: base.serverProfileId,
    uploadId,
    roomId,
    attachmentId,
    ciphertextSize
  };
}

export async function storeEncryptedFileUploadBinary({ userId, uploadId, chunkIndex, binaryData }) {
  assertDeliveryPersistenceReady();
  const session = getUploadSession(uploadId, userId);
  const work = session.work.then(async () => {
    const expectedLength = Math.min(ROOM_UPLOAD_CHUNK_BYTES, session.ciphertextSize - session.writtenBytes);
    if (session.stored || chunkIndex !== session.nextChunkIndex || !Buffer.isBuffer(binaryData) || binaryData.length !== expectedLength) {
      throw createCodedError(UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk, 'Encrypted upload chunk index or length does not match');
    }
    refreshUploadSessionExpiry(session);
    await session.reservation.assertWithin(session.writtenBytes + binaryData.length);
    await appendChunk({ blobId: session.blobId, chunkIndex, bytes: binaryData });
    getUploadSession(uploadId, userId);
    session.hash.update(binaryData);
    session.writtenBytes += binaryData.length;
    session.nextChunkIndex++;
    if (session.writtenBytes === session.ciphertextSize) {
      session.stored = true;
      session.ciphertextSha256 = session.hash.digest('base64url');
      if (session.socket?.pendingEncryptedUploadId === uploadId) delete session.socket.pendingEncryptedUploadId;
    }
    refreshUploadSessionExpiry(session);
  });
  session.work = work.then(() => undefined, () => undefined);
  try { await work; }
  catch (error) { await retireUploadSession(uploadId); throw mapStorageFailure(error); }
  return { serverProfileId: session.base.serverProfileId, uploadId: session.uploadId, roomId: session.roomId,
    attachmentId: session.attachmentId, ciphertextSize: session.ciphertextSize, chunkIndex, complete: session.stored, success: true };
}

export async function discardEncryptedFileUploadSession({ userId, uploadId }) {
  const session = uploadSessions.get(requireUuid(uploadId, 'uploadId'));
  if (!session || session.userId !== requireString(userId, 'userId')) return false;
  return await retireUploadSession(uploadId);
}

async function replayAttachmentEvent(trx, normalizedEvent, userId, roomId, senderDeviceId) {
  return await loadCommittedApplicationEventReplay(trx, {
    ...normalizedEvent, userId, roomId, senderDeviceId,
    authenticatedDataBytes: normalizedEvent.authenticatedData.bytes
  });
}

export async function completeEncryptedFileUpload({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'uploadId',
    'roomId',
    'attachmentId',
    'uploaderDeviceId',
    'encryptedAttachmentEvent'
  ], 'e2eeCompleteEncryptedRoomFileUpload data');
  const uploadId = requireUuid(data.uploadId, 'uploadId');
  const roomId = requireUuid(data.roomId, 'roomId');
  const attachmentId = requireUuid(data.attachmentId, 'attachmentId');
  const uploaderDeviceId = requireUuid(data.uploaderDeviceId, 'uploaderDeviceId');
  const normalizedEvent = normalizeEncryptedAttachmentEvent(data.encryptedAttachmentEvent, {
    base,
    userId,
    roomId,
    senderDeviceId: uploaderDeviceId,
    visibleEventType: 'attachment.add'
  });
  if (normalizedEvent.visibleTargetAttachmentId !== attachmentId) {
    throw new Error('encrypted attachment add target does not match attachmentId');
  }
  const serverMaxPlaintextBytes = await getRoomAttachmentMaxPlaintextBytes();
  const maxActiveBytesPerUser = await getRuntimeConfigValue('chat.attachments.maxActiveBytesPerUser', 536870912);
  const maxActiveBytesPerRoom = await getRuntimeConfigValue('chat.attachments.maxActiveBytesPerRoom', 1073741824);
  let session = null;
  let attachment = null;
  const currentSession = uploadSessions.get(uploadId);
  const commitTransaction = () => runAuthorityWriteTransaction(async (trx) => {
    const replay = await replayAttachmentEvent(trx, normalizedEvent, userId, roomId, uploaderDeviceId);
    if (replay) {
      attachment = await trx.selectFrom('e2ee_file_attachments').select(['room_id', 'uploader_user_id', 'uploader_device_id', 'attachment_client_id', 'ciphertext_size', 'ciphertext_sha256'])
        .where('event_id', '=', Number(replay.event.eventId)).executeTakeFirst();
      if (!attachment || String(attachment.room_id) !== roomId
        || String(attachment.uploader_user_id) !== userId
        || String(attachment.uploader_device_id) !== uploaderDeviceId
        || String(attachment.attachment_client_id) !== attachmentId) {
        throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'Committed attachment does not match completion');
      }
      return replay;
    }
    await trx
      .selectFrom('e2ee_server_profiles')
      .select(['server_profile_id'])
      .$call(lockForUpdate)
      .executeTakeFirstOrThrow();
    const access = await requireRoomAccess({
      userId,
      roomId,
      action: 'upload',
      surface: 'e2ee_room_file_upload_complete',
      queryDb: trx
    });
    session = getUploadSession(uploadId, userId);
    if (session.roomId !== roomId || session.attachmentId !== attachmentId || session.uploaderDeviceId !== uploaderDeviceId) {
      throw new Error('encrypted attachment upload session does not match commit request');
    }
    if (!session.stored) throw new Error('encrypted attachment binary payload was not uploaded');
    requireCurrentPrivateRoomMembershipGeneration(access, session.membershipGeneration, 'encrypted attachment upload session');
    const room = await requireRoomConversation(trx, { roomId: session.roomId, forUpdate: true });
    const uploadPolicy = evaluateRoomUploadPolicy(room, { byteSize: session.ciphertextSize, kind: 'encrypted', serverMaxPlaintextBytes });
    if (uploadPolicy === 'disabled') throw createCodedError(ATTACHMENT_UPLOAD_REFUSAL_CODES.disabled, 'encrypted room file upload is disabled');
    if (uploadPolicy === 'too_large') throw createCodedError(ATTACHMENT_UPLOAD_REFUSAL_CODES.tooLarge, 'encrypted room attachment exceeds the current file-size limit');
    const activeBytes = async (query) => {
      const row = await query
        .select((eb) => eb.fn.sum('ciphertext_size').as('total'))
        .where('ciphertext_revoked_at', 'is', null)
        .executeTakeFirst();
      return Number(row?.total ?? 0);
    };
    const [userBytes, roomBytes] = await Promise.all([
      activeBytes(trx.selectFrom('e2ee_file_attachments').where('uploader_user_id', '=', userId)),
      activeBytes(trx.selectFrom('e2ee_file_attachments').where('room_id', '=', session.roomId))
    ]);
    if (
      userBytes + session.ciphertextSize > maxActiveBytesPerUser
      || roomBytes + session.ciphertextSize > maxActiveBytesPerRoom
    ) {
      throw createCodedError(ATTACHMENT_UPLOAD_REFUSAL_CODES.storageQuota, 'encrypted attachment storage quota is exhausted');
    }
    const event = await storeRoomEventInTransaction(trx, {
      base: session.base,
      userId,
      roomId: session.roomId,
      mlsGroupId: normalizedEvent.mlsGroupId,
      groupSequence: normalizedEvent.groupSequence,
      epoch: normalizedEvent.epoch,
      eventKind: normalizedEvent.eventKind,
      visibleEventType: normalizedEvent.visibleEventType,
      visibleTargetEventId: normalizedEvent.visibleTargetEventId,
      visibleTargetAttachmentId: normalizedEvent.visibleTargetAttachmentId,
      senderDeviceId: session.uploaderDeviceId,
      recipientDeviceId: normalizedEvent.recipientDeviceId,
      clientEventId: normalizedEvent.clientEventId,
      reservationId: normalizedEvent.reservationId,
      mlsMessage: normalizedEvent.mlsMessage,
      authenticatedData: normalizedEvent.authenticatedData.encoded
    });
    const storedAttachmentId = crypto.randomUUID();
    await trx
      .insertInto('e2ee_file_attachments')
      .values({
        attachment_id: storedAttachmentId,
        event_id: Number(event.event.eventId),
        room_id: session.roomId,
        uploader_user_id: userId,
        uploader_device_id: session.uploaderDeviceId,
        attachment_client_id: session.attachmentId,
        storage_key: `room/${session.roomId}/attachment/${session.attachmentId}`,
        ciphertext_sha256: session.ciphertextSha256,
        ciphertext_size: session.ciphertextSize,
        metadata: toJsonColumn({}),
        membership_generation: session.membershipGeneration,
        deleted_at: null,
        deleted_by_user_id: null,
        delete_event_id: null,
        ciphertext_revoked_at: null
      })
      .execute();
    await linkBlobInTransaction(trx, { blobId: session.blobId, e2eeAttachmentId: storedAttachmentId });
    return event;
  });
  const commit = commitTransaction().catch(async thrownError => {
    const error = mapStorageFailure(thrownError);
    if (!ATTACHMENT_COMPLETION_REFUSAL_CODES.includes(error.code)) throw error;
    const settlement = await runAuthorityWriteTransaction(async trx => {
      const reservation = await trx.selectFrom('e2ee_application_event_sequence_reservations')
        .select(['server_profile_id', 'room_id', 'mls_group_id', 'sender_user_id', 'sender_device_id', 'client_event_id', 'group_sequence', 'epoch'])
        .where('reservation_id', '=', normalizedEvent.reservationId).$call(lockForUpdate).executeTakeFirst();
      if (reservation && (String(reservation.server_profile_id) !== base.serverProfileId || String(reservation.room_id) !== roomId
        || Buffer.compare(Buffer.from(reservation.mls_group_id), normalizedEvent.mlsGroupId) !== 0
        || String(reservation.sender_user_id) !== userId || String(reservation.sender_device_id) !== uploaderDeviceId
        || String(reservation.client_event_id) !== normalizedEvent.clientEventId
        || Number(reservation.group_sequence) !== normalizedEvent.groupSequence || Number(reservation.epoch) !== normalizedEvent.epoch)) {
        throw createCodedError('E2EE_IDEMPOTENCY_CONFLICT', 'Refused attachment reservation does not match this request');
      }
      return await settleRefusedApplicationEventReservation(trx, {
        roomId, mlsGroupId: normalizedEvent.mlsGroupId, reservationId: normalizedEvent.reservationId
      });
    }).catch(settlementError => {
      if (settlementError.code === 'E2EE_IDEMPOTENCY_CONFLICT') throw settlementError;
      logger.error('Attachment completion refusal settlement failed', { refusalCode: error.code, error: settlementError.message, stack: settlementError.stack });
      const failure = createCodedError('E2EE_COMMIT_ACK_UNCONFIRMED', 'Could not settle the attachment request. Retry to check delivery.');
      failure.cause = new AggregateError([error, settlementError], 'Attachment completion and reservation settlement failed');
      throw failure;
    });
    if (settlement === 'missing' && error.code !== CONVERSATION_ACCESS_DENIED_CODE) throw createCodedError(APP_EVENT_RESERVATION_NOT_FOUND_CODE, 'encrypted room event reservation was not found');
    if (settlement !== 'consumed') throw error;
    return await commitTransaction();
  });
  if (currentSession && currentSession.userId === userId) {
    const previousWork = currentSession.work;
    currentSession.work = Promise.all([previousWork, commit.then(() => { if (session) session.adopted = true; }, () => undefined)]).then(() => undefined);
  }
  let stored;
  try {
    stored = await releaseEncryptedAttachmentUploadSessionAfterCommit(() => commit, async () => {
      if (session) { session.adopted = true; await retireUploadSession(session.uploadId); }
    });
  } catch (error) {
    if (ATTACHMENT_COMPLETION_REFUSAL_CODES.includes(error.code) || UNRESOLVABLE_COMMIT_CODES.includes(error.code)) {
      try { await retireUploadSession(uploadId); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Attachment refusal retirement failed'); }
    }
    throw error;
  }
  return {
    success: true,
    serverProfileId: base.serverProfileId,
    uploadId,
    roomId,
    attachmentId,
    ciphertextSize: session === null ? Number(attachment.ciphertext_size) : session.ciphertextSize,
    event: stored.event,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
  };
}

export async function deleteEncryptedRoomFileAttachment({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'roomId',
    'attachmentId',
    'deleterDeviceId',
    'encryptedAttachmentEvent'
  ], 'e2eeDeleteEncryptedRoomFileAttachment data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const attachmentId = requireUuid(data.attachmentId, 'attachmentId');
  const deleterDeviceId = requireUuid(data.deleterDeviceId, 'deleterDeviceId');
  const normalizedEvent = normalizeEncryptedAttachmentEvent(data.encryptedAttachmentEvent, {
    base,
    userId,
    roomId,
    senderDeviceId: deleterDeviceId,
    visibleEventType: 'attachment.delete'
  });
  if (normalizedEvent.visibleTargetAttachmentId !== attachmentId) {
    throw new Error('encrypted attachment delete target does not match attachmentId');
  }
  const commitTransaction = () => runAuthorityWriteTransaction(async (trx) => {
    const replay = await replayAttachmentEvent(trx, normalizedEvent, userId, roomId, deleterDeviceId);
    if (replay) return replay;
    await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_room_file_delete', queryDb: trx });
    await requireRoomConversation(trx, { roomId, forUpdate: true });
    const attachment = await trx
      .selectFrom('e2ee_file_attachments')
      .select(['attachment_id', 'event_id', 'room_id', 'uploader_user_id', 'uploader_device_id', 'attachment_client_id', 'ciphertext_sha256', 'ciphertext_size', 'deleted_at', 'ciphertext_revoked_at'])
      .where('room_id', '=', roomId)
      .where('attachment_client_id', '=', attachmentId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!attachment || attachment.deleted_at !== null || attachment.ciphertext_revoked_at !== null) {
      throw createCodedError(ROOM_MUTATION_TARGET_NOT_FOUND_CODE, 'encrypted room attachment was not found');
    }
    const attachmentEvent = await trx
      .selectFrom('e2ee_group_events')
      .selectAll()
      .where('event_id', '=', Number(attachment.event_id))
      .where('room_id', '=', roomId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (
      !attachmentEvent
      || String(attachmentEvent.visible_event_type) !== 'attachment.add'
      || Buffer.compare(Buffer.from(attachmentEvent.mls_group_id), Buffer.from(normalizedEvent.mlsGroupId)) !== 0
      || Number(attachmentEvent.visible_target_event_id) !== normalizedEvent.visibleTargetEventId
      || String(attachmentEvent.visible_target_attachment_id) !== attachmentId
    ) {
      throw createCodedError(ROOM_MUTATION_TARGET_NOT_FOUND_CODE, 'encrypted attachment target does not match stored attachment');
    }
    await requireRoomAccess({
      userId,
      roomId,
      action: String(attachment.uploader_user_id) === userId ? 'delete_own' : 'file_moderate',
      surface: 'e2ee_room_file_delete',
      queryDb: trx
    });
    const event = await storeRoomEventInTransaction(trx, {
      base,
      userId,
      roomId,
      mlsGroupId: normalizedEvent.mlsGroupId,
      groupSequence: normalizedEvent.groupSequence,
      epoch: normalizedEvent.epoch,
      eventKind: normalizedEvent.eventKind,
      visibleEventType: normalizedEvent.visibleEventType,
      visibleTargetEventId: normalizedEvent.visibleTargetEventId,
      visibleTargetAttachmentId: normalizedEvent.visibleTargetAttachmentId,
      senderDeviceId: deleterDeviceId,
      recipientDeviceId: normalizedEvent.recipientDeviceId,
      clientEventId: normalizedEvent.clientEventId,
      reservationId: normalizedEvent.reservationId,
      mlsMessage: normalizedEvent.mlsMessage,
      authenticatedData: normalizedEvent.authenticatedData.encoded
    });
    const blob = await trx.selectFrom('file_blobs').select('blob_id').where('e2ee_attachment_id', '=', attachment.attachment_id).executeTakeFirst();
    if (blob) await deleteBlob(blob.blob_id, trx);
    const deletedAt = new Date(event.event.createdAt);
    await trx
      .updateTable('e2ee_file_attachments')
      .set({
        deleted_at: deletedAt,
        deleted_by_user_id: userId,
        delete_event_id: Number(event.event.eventId),
        ciphertext_revoked_at: deletedAt,
        ciphertext_sha256: null,
        ciphertext_size: 0
      })
      .where('room_id', '=', roomId)
      .where('attachment_client_id', '=', attachmentId)
      .execute();
    return event;
  });
  const stored = await commitTransaction().catch(async error => {
    if (!SETTLED_COMMIT_REFUSAL_CODES.includes(error.code)) throw error;
    const settlement = await runAuthorityWriteTransaction(trx => settleRefusedApplicationEventReservation(trx, {
      roomId, mlsGroupId: normalizedEvent.mlsGroupId, reservationId: normalizedEvent.reservationId
    }));
    if (settlement === 'missing' && error.code !== CONVERSATION_ACCESS_DENIED_CODE) throw createCodedError(APP_EVENT_RESERVATION_NOT_FOUND_CODE, 'encrypted room event reservation was not found');
    if (settlement !== 'consumed') throw error;
    return await commitTransaction();
  });
  return {
    serverProfileId: base.serverProfileId,
    roomId,
    attachmentId,
    event: stored.event,
    postAckFanout: encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
  };
}

export async function createEncryptedRoomAttachmentDownloadTicket({ userId, data }) {
  assertDeliveryPersistenceReady();
  assertExactObject(data, ['serverProfileId', 'roomId', 'requesterDeviceId', 'attachmentId'], 'e2eeCreateEncryptedRoomAttachmentDownloadTicket data');
  const serverProfileId = requireString(data.serverProfileId, 'serverProfileId');
  await requireServerProfileIdMatches(serverProfileId);
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const attachmentId = requireUuid(data.attachmentId, 'attachmentId');
  const ticket = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + ENCRYPTED_ATTACHMENT_DOWNLOAD_TICKET_TTL_MS);
  let membershipGeneration = null;
  await runAuthorityWriteTransaction(async (trx) => {
    const access = await requireRoomMailboxReadAccess({ userId, roomId, action: 'download', surface: 'e2ee_room_file_download_ticket', queryDb: trx });
    membershipGeneration = deliveryMembershipGeneration(access);
    await requireTrustedDevice(trx, {
      serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'encrypted room attachment download'
    });
    const attachment = await readRoomMailboxTarget({ query: trx
      .selectFrom('e2ee_file_attachments')
      .select(['attachment_id', 'event_id', 'room_id', 'uploader_user_id', 'uploader_device_id', 'attachment_client_id', 'ciphertext_sha256', 'ciphertext_size', 'deleted_at', 'ciphertext_revoked_at'])
      .where('room_id', '=', roomId)
      .where('attachment_client_id', '=', attachmentId), access, eventIdColumn: 'event_id' });
    if (!attachment || attachment.deleted_at !== null || attachment.ciphertext_revoked_at !== null) {
      throw createCodedError('E2EE_ATTACHMENT_NOT_FOUND', 'encrypted room attachment was not found');
    }
    await trx
      .insertInto('e2ee_attachment_download_tickets')
      .values({
        ticket_id: ticket,
        attachment_id: String(attachment.attachment_id),
        requester_user_id: userId,
        requester_device_id: requesterDeviceId,
        membership_generation: membershipGeneration,
        expires_at: expiresAt
      })
      .execute();
  });
  return {
    serverProfileId,
    roomId,
    attachmentId,
    ticket,
    expiresAt: expiresAt.toISOString()
  };
}

export async function getEncryptedFileAttachmentDownload({ userId, attachmentId, ticket, requesterDeviceId, proof }) {
  assertDeliveryPersistenceReady();
  const normalizedAttachmentId = requireUuid(attachmentId, 'attachmentId');
  const normalizedTicket = requireUuid(ticket, 'ticket');
  const normalizedRequesterDeviceId = requireUuid(requesterDeviceId, 'requesterDeviceId');
  const serverProfileId = await getServerProfileId();
  const now = new Date();
  const row = await runAuthorityWriteTransaction(async (trx) => {
    const ticketRow = await trx
      .selectFrom('e2ee_attachment_download_tickets')
      .selectAll()
      .where('ticket_id', '=', normalizedTicket)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!ticketRow || String(ticketRow.requester_user_id) !== userId || normalizeDate(ticketRow.expires_at, 'expires_at').getTime() <= now.getTime()) {
      throw createCodedError('E2EE_DOWNLOAD_TICKET_INVALID', 'download ticket is invalid');
    }
    const target = await trx
      .selectFrom('e2ee_file_attachments')
      .select('room_id')
      .where('attachment_id', '=', String(ticketRow.attachment_id))
      .executeTakeFirst();
    if (!target) {
      throw createCodedError('E2EE_ATTACHMENT_NOT_FOUND', 'encrypted room attachment was not found');
    }
    const access = await requireRoomMailboxReadAccess({ userId, roomId: String(target.room_id), action: 'download', surface: 'e2ee_room_file_download', queryDb: trx });
    requireCurrentPrivateRoomMembershipGeneration(access, ticketRow.membership_generation, 'encrypted attachment download ticket');
    const attachment = await readRoomMailboxTarget({ query: trx.selectFrom('e2ee_file_attachments')
      .select(['attachment_id', 'event_id', 'room_id', 'uploader_user_id', 'uploader_device_id', 'attachment_client_id', 'ciphertext_sha256', 'ciphertext_size', 'deleted_at', 'ciphertext_revoked_at'])
      .where('attachment_id', '=', String(ticketRow.attachment_id))
      .where('attachment_client_id', '=', normalizedAttachmentId), access, eventIdColumn: 'event_id' });
    if (!attachment) throw createCodedError('E2EE_ATTACHMENT_NOT_FOUND', 'encrypted room attachment was not found');
    if (attachment.deleted_at !== null || attachment.ciphertext_revoked_at !== null) {
      throw createCodedError('E2EE_ATTACHMENT_NOT_FOUND', 'encrypted room attachment was not found');
    }
    if (String(ticketRow.requester_device_id) !== normalizedRequesterDeviceId) {
      throw createCodedError('E2EE_DOWNLOAD_PROOF_INVALID', 'download ticket was not issued to the requesting device');
    }
    const requesterDevice = await requireTrustedDevice(trx, {
      serverProfileId,
      userId,
      deviceId: normalizedRequesterDeviceId,
      purpose: 'encrypted room attachment download proof'
    });
    assertEncryptedAttachmentDownloadProof({
      proof,
      expected: {
        serverProfileId,
        roomId: String(attachment.room_id),
        attachmentId: normalizedAttachmentId,
        ticket: normalizedTicket,
        requesterDeviceId: normalizedRequesterDeviceId
      },
      devicePublicKey: encodeBase64Url(requesterDevice.identity_public_key),
      ticketExpiresAt: isoTimestamp(ticketRow.expires_at, 'expires_at')
    });
    await trx
      .deleteFrom('e2ee_attachment_download_tickets')
      .where('ticket_id', '=', normalizedTicket)
      .execute();
    return attachment;
  });
  return {
    attachmentId: normalizedAttachmentId,
    roomId: String(row.room_id),
    blobId: (await db().selectFrom('file_blobs').select('blob_id').where('e2ee_attachment_id', '=', row.attachment_id).executeTakeFirstOrThrow()).blob_id,
    ciphertextSize: Number(row.ciphertext_size),
    ciphertextSha256: String(row.ciphertext_sha256)
  };
}

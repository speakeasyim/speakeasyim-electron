import { requireReplacementPendingDevice } from './identityReplacement.js';
import { ROOM_AUTHORITY_REQUEST_FIELDS } from '../../../shared/e2eeDeliveryContract.mjs';
import { runRoomAuthorityDomainTransaction, roomHasAccessRevokedLeafInTransaction } from './mlsLifecycleKernel.js';
import {
  SETTLED_COMMIT_REFUSAL_CODES, CONVERSATION_ACCESS_DENIED_CODE, APP_EVENT_RESERVATION_NOT_FOUND_CODE,
  ENCRYPTED_ROOM_EVENT_MAX_AUTHENTICATED_DATA_BYTES,
  ENCRYPTED_ROOM_EVENT_MAX_PAYLOAD_BYTES,
  ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT,
  ENCRYPTED_ROOM_HISTORY_PAGE_MAX_BYTES,
  ENCRYPTED_ROOM_SINGLE_EVENT_PAGE_MAX_BYTES,
} from '../../../shared/e2eeDeliveryContract.mjs';
import { requireRoomAccess, requireRoomMailboxReadAccess, applyRoomMailboxReadWindow } from '../conversationAccessService.js';
import {
  hasPendingAccountDeletionRoomTask,
  resolvePendingAccountDeletionRoomTask
} from '../accountAccess.js';
import { broadcastE2eeRoomEventToDevice } from '../e2eeSocketEvents.js';
import { db, isPostgres, withOperationProtectedTableScope } from '../kyselyDb.js';
import {
  loadOwnerAuthorityChain,
  attachOwnerRoleTransitionEvidenceToEvents,
  attachRoomAdmissionAuthorizationEvidenceToEvents,
  verifyOwnerRoleTransitionSignatureInTransaction
} from '../privateRoomMembership/roomAdmissionAuthorization.js';
import {
  assertExactObject,
  BASE_CONTRACT_FIELDS,
  decodeOwnerRoleTransitionAuthenticatedData,
  decodeBase64Url,
  deliveryMembershipGeneration,
  PROTOCOL_CONTROL_EVENT_KINDS,
  ROOM_CATCH_UP_EVENT_KINDS,
  requireBase64Url,
  requireBoundedBase64Url,
  requireCurrentPrivateRoomMembershipGeneration,
  requireNullableSafeInteger,
  requireNullableString,
  requireNullableUuid,
  requireSafeInteger,
  requireString,
  requireUuid,
  SEND_EVENT_FIELDS,
  SEND_APPLICATION_EVENT_FIELDS,
  USER_VISIBLE_APPLICATION_EVENT_KINDS
} from './contracts.js';
import {
  countMailboxRowsForEvent,
  deliveryDevicesForEvent,
  encryptedRoomEventAvailableFanout,
  encryptedRoomProtocolControlFanout,
  filterCurrentDeliveryGeneration,
  insertDeliveryRowsForDevices,
  listRoomMlsMemberDeviceIdSet,
  mapEventRow,
  mapRoomSecurityNoticeRow,
  requireActiveRoomMlsDevice,
  requireRoomConversation,
  requireTrustedDevice,
  storeRoomEventInTransaction,
  settleRefusedApplicationEventReservation
} from './mlsLifecycleKernel.js';
import { transferPrivateRoomOwnershipUnderMembershipLock } from '../privateRoomMembership/membershipEffects.js';
import {
  jsonArrayValue,
  withPrivateRoomMembershipMutationInTransaction
} from '../privateRoomMembership/mutationKernel.js';
import {
  normalizeBaseContract,
  requireServerProfileIdMatches
} from './serverProfileContract.js';
import {
  assertDeliveryPersistenceReady,
  createCodedError,
  lockForUpdate,
  nowTimingMs,
  runAuthorityWriteTransaction,
} from './transactionInfra.js';
import { sql } from 'kysely';

const READABLE_APPLICATION_EVENT_TYPES = Object.freeze(['message.create', 'poll.create']);

// delete-for-me suppression is per-user, so every per-user read surface
// must apply the SAME predicate. One definition, applied in the same call
// position as filterCurrentDeliveryGeneration. markEncryptedRoomEventsRead is
// deliberately excluded: suppressing rows there would turn a stale client's
// mark-read into a hard E2EE_READ_TARGET_STALE.
function withoutUserDeletedMessages(query, userId) {
  return query.where(sql`NOT EXISTS (
        SELECT 1 FROM chat_message_user_deletions AS suppression
        WHERE suppression.user_id = ${userId}
          AND suppression.room_id = event.room_id
          AND suppression.message_id = CAST(event.event_id AS text)
      )`);
}

const ROOM_HISTORY_EVENT_KINDS = new Set(['mls_commit', ...USER_VISIBLE_APPLICATION_EVENT_KINDS]);

function importedHistoryTransferEvent(eb, { roomId, userId, requesterDeviceId, access }) {
  const membershipGeneration = deliveryMembershipGeneration(access);
  const imported = eb
    .selectFrom('e2ee_history_transfer_imported_events as imported_event')
    .innerJoin('e2ee_history_transfer_requests as imported', (join) => join
      .onRef('imported.request_id', '=', 'imported_event.request_id'))
    .select('imported_event.event_id')
    .whereRef('imported_event.event_id', '=', 'event.event_id')
    .where('imported.room_id', '=', roomId)
    .where('imported.requester_user_id', '=', userId)
    .where('imported.requester_device_id', '=', requesterDeviceId)
    .where('imported.status', '=', 'approved')
    .where('imported.recipient_imported_at', 'is not', null);
  return membershipGeneration === null ? imported : imported.where('imported.requester_membership_generation', '=', membershipGeneration);
}

function restoredRecoveryHistoryEvent(eb, { userId, requesterDeviceId }) {
  return eb
    .selectFrom('e2ee_recovery_history_records as restored_history')
    .innerJoin('e2ee_recovery_recovered_devices as recovered', (join) => join
      .onRef('recovered.record_id', '=', 'restored_history.record_id'))
    .select('restored_history.event_id')
    .whereRef('restored_history.event_id', '=', 'event.event_id')
    .where('restored_history.user_id', '=', userId)
    .where('recovered.user_id', '=', userId)
    .where('recovered.replacement_device_id', '=', requesterDeviceId);
}

const OWNER_ROLE_TRANSITION_SEND_EVENT_FIELDS = Object.freeze([
  ...SEND_EVENT_FIELDS,
  ...ROOM_AUTHORITY_REQUEST_FIELDS,
  'ownerRoleTransitionSignature',
  'ownerRoleTransitionSignerCertificateChain'
]);

function normalizeOwnerRoleTransitionProof(data, eventKind) {
  if (eventKind !== 'owner_role_transition') {
    return {
      signature: null,
      signerCertificateChain: null
    };
  }
  const signature = requireBase64Url(
    data.ownerRoleTransitionSignature,
    'ownerRoleTransitionSignature'
  );
  if (
    !Array.isArray(data.ownerRoleTransitionSignerCertificateChain)
    || data.ownerRoleTransitionSignerCertificateChain.length === 0
  ) {
    throw new Error('ownerRoleTransitionSignerCertificateChain must be a non-empty array');
  }
  return {
    signature,
    signerCertificateChain: data.ownerRoleTransitionSignerCertificateChain
  };
}

async function attachEncryptedRoomEventEvidenceToEvents(queryDb, events) {
  const withAdmissionAuthorization = await attachRoomAdmissionAuthorizationEvidenceToEvents(
    queryDb,
    events
  );
  return await attachOwnerRoleTransitionEvidenceToEvents(queryDb, withAdmissionAuthorization);
}

async function attachEncryptedRoomEventEvidenceToEvent(queryDb, event) {
  if (event === null || event === undefined) {
    return event;
  }
  const [attached] = await attachEncryptedRoomEventEvidenceToEvents(queryDb, [event]);
  return attached;
}

const ROOM_SECURITY_NOTICE_PAGE_LIMIT = 100;

const ROOM_EVENT_REPLAY_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'roomId',
  'mlsGroupId',
  'requesterDeviceId',
  'pageDirection',
  'afterSequence',
  'limit'
]);


const ROOM_SECURITY_NOTICE_READ_FIELDS = Object.freeze([
  'serverProfileId',
  'roomId',
  'requesterDeviceId',
  'afterNoticeId',
  'limit'
]);

const ROOM_CATCH_UP_PAGE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'roomId',
  'mlsGroupId',
  'requesterDeviceId',
  'replacementId',
  'fromEpoch',
  'throughEpoch',
  'afterSequence',
  'limit'
]);

const ROOM_EPHEMERAL_EVENT_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'roomId',
  'mlsGroupId',
  'epoch',
  'visibleEventType',
  'senderDeviceId',
  'ciphertext',
  'authenticatedData'
]);

const ROOM_EPHEMERAL_EVENT_KIND = 'room_ephemeral';

function roundedTimingMs(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 1000) / 1000 : null;
}

function createE2eeSendTimingCollector() {
  let transactionStartedAtMs = null;
  let transactionWorkStartedAtMs = null;
  let transactionWorkFinishedAtMs = null;
  let transactionTotalMs = null;
  const counters = {
    mailboxTargetDeviceCount: 0,
    mailboxDeliveryRowCount: 0
  };
  const timings = {
    transactionBeginMs: null,
    transactionWorkMs: null,
    transactionCommitMs: null,
    roomAccessCheckMs: null,
    trustedSenderCheckMs: null,
    roomConversationCheckMs: null,
    groupLockSelectMs: null,
    activeSenderCheckMs: null,
    authenticatedDataDecodeMs: null,
    storeEventMs: null,
    mailboxTargetSelectMs: null,
    mailboxBulkInsertMs: null
  };
  return {
    markTransactionStarted() {
      transactionStartedAtMs = nowTimingMs();
    },
    markTransactionWorkStarted() {
      transactionWorkStartedAtMs = nowTimingMs();
      if (transactionStartedAtMs !== null) {
        timings.transactionBeginMs = roundedTimingMs(transactionWorkStartedAtMs - transactionStartedAtMs);
      }
    },
    markTransactionWorkFinished() {
      transactionWorkFinishedAtMs = nowTimingMs();
      if (transactionWorkStartedAtMs !== null) {
        timings.transactionWorkMs = roundedTimingMs(transactionWorkFinishedAtMs - transactionWorkStartedAtMs);
      }
    },
    markTransactionFinished() {
      const finishedAtMs = nowTimingMs();
      if (transactionStartedAtMs !== null) {
        transactionTotalMs = roundedTimingMs(finishedAtMs - transactionStartedAtMs);
      }
      if (transactionWorkFinishedAtMs !== null) {
        timings.transactionCommitMs = roundedTimingMs(finishedAtMs - transactionWorkFinishedAtMs);
      }
    },
    recordDuration(fieldName, started) {
      timings[fieldName] = roundedTimingMs(nowTimingMs() - started);
    },
    setMailboxCounts({ targetDeviceCount, deliveryRowCount }) {
      counters.mailboxTargetDeviceCount = Number.isFinite(Number(targetDeviceCount)) ? Number(targetDeviceCount) : 0;
      counters.mailboxDeliveryRowCount = Number.isFinite(Number(deliveryRowCount)) ? Number(deliveryRowCount) : 0;
    },
    snapshot() {
      return {
        transactionTotalMs,
        transactionBeginMs: timings.transactionBeginMs,
        transactionWorkMs: timings.transactionWorkMs,
        transactionCommitMs: timings.transactionCommitMs,
        roomAccessCheckMs: timings.roomAccessCheckMs,
        trustedSenderCheckMs: timings.trustedSenderCheckMs,
        roomConversationCheckMs: timings.roomConversationCheckMs,
        groupLockSelectMs: timings.groupLockSelectMs,
        activeSenderCheckMs: timings.activeSenderCheckMs,
        authenticatedDataDecodeMs: timings.authenticatedDataDecodeMs,
        storeEventMs: timings.storeEventMs,
        mailboxTargetSelectMs: timings.mailboxTargetSelectMs,
        mailboxBulkInsertMs: timings.mailboxBulkInsertMs,
        mailboxTargetDeviceCount: counters.mailboxTargetDeviceCount,
        mailboxDeliveryRowCount: counters.mailboxDeliveryRowCount
      };
    }
  };
}

export async function enqueueFinalizedPrivateRoomBootstrapDeliveryInTransaction(trx, {
  roomId,
  bootstrapEventId
}) {
  assertDeliveryPersistenceReady();
  const normalizedRoomId = requireUuid(roomId, 'roomId');
  const normalizedBootstrapEventId = requireSafeInteger(bootstrapEventId, 'bootstrapEventId', { min: 1 });
  const event = await trx
    .selectFrom('e2ee_group_events as event')
    .innerJoin('e2ee_conversation_groups as grp', (join) => join
      .onRef('grp.room_id', '=', 'event.room_id')
      .onRef('grp.mls_group_id', '=', 'event.mls_group_id'))
    .selectAll('event')
    .select(['grp.epoch as group_epoch'])
    .where('event.event_id', '=', normalizedBootstrapEventId)
    .where('event.room_id', '=', normalizedRoomId)
    .$call(lockForUpdate)
    .executeTakeFirst();
  if (!event) {
    throw createCodedError('E2EE_PRIVATE_BOOTSTRAP_EVENT_NOT_FOUND', 'private room bootstrap event was not found for finalize delivery');
  }
  if (String(event.event_kind) !== 'mls_commit' || Number(event.group_sequence) !== 1) {
    throw createCodedError('E2EE_PRIVATE_BOOTSTRAP_EVENT_INVALID', 'private room bootstrap delivery requires the MLS create commit event');
  }
  const existingMailboxCount = await countMailboxRowsForEvent(trx, normalizedBootstrapEventId);
  if (existingMailboxCount > 0) {
    return {
      event: await attachEncryptedRoomEventEvidenceToEvent(trx, mapEventRow(event)),
      deliveryDevices: [],
      mailboxTargetDeviceCount: existingMailboxCount,
      mailboxDeliveryRowCount: existingMailboxCount,
      alreadyEnqueued: true
    };
  }
  const deliveryDevices = await deliveryDevicesForEvent(trx, {
    serverProfileId: String(event.server_profile_id),
    roomId: normalizedRoomId,
    mlsGroupId: event.mls_group_id,
    eventEpoch: Number(event.group_epoch)
  });
  const mailboxDeliveryRowCount = await insertDeliveryRowsForDevices(trx, {
    eventId: normalizedBootstrapEventId,
    devices: deliveryDevices,
    senderDeviceId: String(event.sender_device_id)
  });
  return {
    event: await attachEncryptedRoomEventEvidenceToEvent(trx, mapEventRow(event)),
    deliveryDevices,
    mailboxTargetDeviceCount: deliveryDevices.length,
    mailboxDeliveryRowCount,
    alreadyEnqueued: false
  };
}

function createIdentityAuthorityCollector() {
  const indexByJson = new Map();
  const identityAuthorities = [];
  return {
    refFor(identityAuthority) {
      const key = JSON.stringify(identityAuthority);
      if (indexByJson.has(key)) {
        return indexByJson.get(key);
      }
      const index = identityAuthorities.length;
      indexByJson.set(key, index);
      identityAuthorities.push(identityAuthority);
      return index;
    },
    list() {
      return identityAuthorities;
    },
    truncate(count) {
      while (identityAuthorities.length > count) {
        indexByJson.delete(JSON.stringify(identityAuthorities.pop()));
      }
    }
  };
}

async function buildByteBudgetedEventPage(queryDb, pageRows, identityAuthorityCollector, memberDeviceIds = null) {
  const candidates = pageRows.map((row) => {
    const collectedBefore = identityAuthorityCollector.list().length;
    const event = mapEventRow(row, { identityAuthorityCollector, memberDeviceIds });
    return { event, collectedBefore, collectedAfter: identityAuthorityCollector.list().length };
  });
  const attached = await attachEncryptedRoomEventEvidenceToEvents(queryDb, candidates.map(({ event }) => event));
  const events = [];
  let totalBytes = 0;
  let usedIdentityAuthorityCount = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const { collectedBefore, collectedAfter } = candidates[i];
    let bytes = Buffer.byteLength(JSON.stringify(attached[i]), 'utf8');
    for (let index = collectedBefore; index < collectedAfter; index += 1) {
      bytes += Buffer.byteLength(JSON.stringify(identityAuthorityCollector.list()[index]), 'utf8');
    }
    if (i === 0 && bytes > ENCRYPTED_ROOM_SINGLE_EVENT_PAGE_MAX_BYTES) {
      identityAuthorityCollector.truncate(0);
      const { eventId, groupSequence, epoch, eventKind, visibleEventType, senderUserId, senderDeviceId, createdAt } = attached[i];
      return { events: [], truncated: pageRows.length > 1, undeliverableEvent: { eventId, groupSequence, epoch, eventKind, visibleEventType, senderUserId, senderDeviceId, createdAt, byteLength: bytes } };
    }
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ events: [], identityAuthorities: [] }), 'utf8')
      + events.length + Math.max(0, collectedAfter - 1);
    if (i > 0 && totalBytes + bytes + envelopeBytes > ENCRYPTED_ROOM_HISTORY_PAGE_MAX_BYTES) {
      identityAuthorityCollector.truncate(usedIdentityAuthorityCount);
      return { events, truncated: true, undeliverableEvent: null };
    }
    events.push(attached[i]);
    totalBytes += bytes;
    usedIdentityAuthorityCount = collectedAfter;
    if (i === 0 && bytes + envelopeBytes > ENCRYPTED_ROOM_HISTORY_PAGE_MAX_BYTES) {
      identityAuthorityCollector.truncate(collectedAfter);
      return { events, truncated: pageRows.length > 1, undeliverableEvent: null };
    }
  }
  return { events, truncated: false, undeliverableEvent: null };
}

export async function sendEncryptedRoomEvent({ userId, data }) {
  assertDeliveryPersistenceReady();
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.reservationId !== 'string' || data.reservationId.trim().length === 0) {
    throw createCodedError('E2EE_APP_EVENT_RESERVATION_REQUIRED', 'encrypted room application event commit requires reservationId');
  }
  const timingCollector = createE2eeSendTimingCollector();
  const base = await normalizeBaseContract(data, SEND_APPLICATION_EVENT_FIELDS, 'e2eeSendEncryptedRoomEvent data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const eventKind = requireString(data.eventKind, 'eventKind');
  if (!USER_VISIBLE_APPLICATION_EVENT_KINDS.has(eventKind)) {
    throw new Error('e2eeSendEncryptedRoomEvent only stores application-level room events');
  }
  requireBoundedBase64Url(data.mlsMessage, 'mlsMessage', ENCRYPTED_ROOM_EVENT_MAX_PAYLOAD_BYTES);
  requireBoundedBase64Url(
    data.authenticatedData,
    'authenticatedData',
    ENCRYPTED_ROOM_EVENT_MAX_AUTHENTICATED_DATA_BYTES
  );
  const storeInput = {
    base,
    userId,
    roomId,
    mlsGroupId: decodeBase64Url('mlsGroupId', mlsGroupIdText),
    groupSequence: requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 }),
    epoch: requireSafeInteger(data.epoch, 'epoch'),
    eventKind,
    visibleEventType: requireNullableString(data.visibleEventType, 'visibleEventType'),
    visibleTargetEventId: requireNullableSafeInteger(data.visibleTargetEventId, 'visibleTargetEventId'),
    visibleTargetAttachmentId: requireNullableUuid(
      data.visibleTargetAttachmentId,
      'visibleTargetAttachmentId'
    ),
    senderDeviceId: requireUuid(data.senderDeviceId, 'senderDeviceId'),
    recipientDeviceId: requireNullableUuid(data.recipientDeviceId, 'recipientDeviceId'),
    clientEventId: requireUuid(data.clientEventId, 'clientEventId'),
    reservationId: requireUuid(data.reservationId, 'reservationId'),
    mlsMessage: decodeBase64Url('mlsMessage', data.mlsMessage),
    authenticatedData: data.authenticatedData,
    timingCollector
  };
  timingCollector.markTransactionStarted();
  const stored = await runAuthorityWriteTransaction(async (trx) => {
    timingCollector.markTransactionWorkStarted();
    try {
      return await storeRoomEventInTransaction(trx, storeInput);
    } finally {
      timingCollector.markTransactionWorkFinished();
    }
  }).catch(async (error) => {
    if (!SETTLED_COMMIT_REFUSAL_CODES.includes(error.code)) throw error;
    const settlement = await runAuthorityWriteTransaction((trx) => settleRefusedApplicationEventReservation(trx, {
      roomId, mlsGroupId: storeInput.mlsGroupId, reservationId: storeInput.reservationId
    }));
    if (settlement === 'missing' && error.code !== CONVERSATION_ACCESS_DENIED_CODE) throw createCodedError(APP_EVENT_RESERVATION_NOT_FOUND_CODE, 'encrypted room event reservation was not found');
    if (settlement !== 'consumed') throw error;
    return await runAuthorityWriteTransaction((trx) => storeRoomEventInTransaction(trx, { ...storeInput, timingCollector: null }));
  });
  timingCollector.markTransactionFinished();
  return {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    event: stored.event,
    mailboxTargetDeviceCount: stored.mailboxTargetDeviceCount,
    mailboxDeliveryRowCount: stored.mailboxDeliveryRowCount,
    timingDiagnostics: timingCollector.snapshot(),
    postAckFanout: stored.shouldFanout === true
      ? encryptedRoomEventAvailableFanout(base.serverProfileId, stored)
      : []
  };
}

export async function sendEncryptedRoomProtocolControlEvent({ userId, socket, data }) {
  assertDeliveryPersistenceReady();
  const eventKind = requireString(data?.eventKind, 'eventKind');
  const base = await normalizeBaseContract(
    data,
    eventKind === 'owner_role_transition'
      ? OWNER_ROLE_TRANSITION_SEND_EVENT_FIELDS
      : [...SEND_EVENT_FIELDS, ...ROOM_AUTHORITY_REQUEST_FIELDS],
    'e2eeSendEncryptedRoomProtocolControlEvent data'
  );
  const roomId = requireUuid(data.roomId, 'roomId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  if (!PROTOCOL_CONTROL_EVENT_KINDS.has(eventKind)) {
    throw new Error('e2eeSendEncryptedRoomProtocolControlEvent only stores protocol-control room events');
  }
  const visibleEventType = requireNullableString(data.visibleEventType, 'visibleEventType');
  if (visibleEventType !== null) {
    throw new Error('protocol-control room events must not set visibleEventType');
  }
  if (requireNullableSafeInteger(data.visibleTargetEventId, 'visibleTargetEventId') !== null) {
    throw new Error('protocol-control room events must not set visibleTargetEventId');
  }
  const groupSequence = requireSafeInteger(data.groupSequence, 'groupSequence', { min: 1 });
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const senderDeviceId = requireUuid(data.senderDeviceId, 'senderDeviceId');
  const clientEventId = requireUuid(data.clientEventId, 'clientEventId');
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  requireBoundedBase64Url(data.mlsMessage, 'mlsMessage', ENCRYPTED_ROOM_EVENT_MAX_PAYLOAD_BYTES);
  requireBoundedBase64Url(
    data.authenticatedData,
    'authenticatedData',
    ENCRYPTED_ROOM_EVENT_MAX_AUTHENTICATED_DATA_BYTES
  );
  const transitionAad = eventKind === 'owner_role_transition'
    ? decodeOwnerRoleTransitionAuthenticatedData(data.authenticatedData, {
      serverProfileId: base.serverProfileId,
      roomId,
      mlsGroupId: mlsGroupIdText,
      groupSequence,
      epoch,
      eventKind
    })
    : null;
  const transitionProof = normalizeOwnerRoleTransitionProof(data, eventKind);
  const stored = await runRoomAuthorityDomainTransaction({ userId, socket, data, executionKind: 'room_protocol_control', phase: 'commit' }, async (trx) => {
    let verifiedTransitionProof = null;
    const cleanupOwnerTransfer = transitionAad
      ? await hasPendingAccountDeletionRoomTask({
          userId,
          roomId,
          actions: ['owner_transfer'],
          database: trx
        })
      : false;
    if (transitionAad) {
      const transition = transitionAad.transition;
      if (
        transition.priorOwnerUserId !== userId
        || transition.priorOwnerDeviceId !== senderDeviceId
      ) {
        throw new Error('owner_role_transition signer does not match prior owner binding');
      }
      const owner = await withOperationProtectedTableScope({
        reason: 'e2eeDeliveryDb.sendEncryptedRoomProtocolControlEvent.ownerRoleTransition',
        tables: ['private_room_members'],
        actions: ['select']
      }, () => trx
        .selectFrom('private_room_members')
        .select(['user_id', 'role', 'membership_generation', 'owner_role_epoch', 'membership_lifecycle_state'])
        .where('room_id', '=', roomId)
        .where('user_id', '=', userId)
        .executeTakeFirst());
      if (
        !owner
        || String(owner.role) !== 'owner'
        || String(owner.membership_lifecycle_state) !== 'active'
        || Number(owner.membership_generation) !== transition.priorOwnerMembershipGeneration
        || Number(owner.owner_role_epoch) !== transition.priorOwnerRoleEpoch
      ) {
        throw new Error('owner_role_transition prior owner authority is stale or invalid');
      }
      const signerDevice = await trx
        .selectFrom('e2ee_devices')
        .select(['device_id'])
        .where('device_id', '=', senderDeviceId)
        .where('user_id', '=', userId)
        .where('trust_state', '=', 'trusted')
        .executeTakeFirst();
      if (!signerDevice) {
        throw new Error('owner_role_transition signer device is not trusted for prior owner');
      }
      verifiedTransitionProof = await verifyOwnerRoleTransitionSignatureInTransaction(trx, {
        transition,
        canonicalBytes: transitionAad.encoded,
        signature: transitionProof.signature,
        signerCertificateChain: transitionProof.signerCertificateChain
      });
      const prior = await withOperationProtectedTableScope({
        reason: 'e2eeDeliveryDb.sendEncryptedRoomProtocolControlEvent.ownerRoleTransitionHead',
        tables: ['private_room_owner_role_transitions'],
        actions: ['select']
      }, () => trx
        .selectFrom('private_room_owner_role_transitions')
        .select(['transition_hash', 'next_owner_role_epoch'])
        .where('room_id', '=', roomId)
        .orderBy('next_owner_role_epoch', 'desc')
        .executeTakeFirst());
      const expectedPriorHash = prior
        ? String(prior.transition_hash)
        : 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
      if (
        transition.priorTransitionHash !== expectedPriorHash
        || (prior && Number(prior.next_owner_role_epoch) !== transition.priorOwnerRoleEpoch)
      ) {
        throw new Error('owner_role_transition prior hash/epoch does not match live transition head');
      }
      const replay = await withOperationProtectedTableScope({
        reason: 'e2eeDeliveryDb.sendEncryptedRoomProtocolControlEvent.ownerRoleTransitionReplay',
        tables: ['private_room_owner_role_transitions'],
        actions: ['select']
      }, () => trx
        .selectFrom('private_room_owner_role_transitions')
        .select(['transition_hash'])
        .where('room_id', '=', roomId)
        .where('nonce', '=', transition.nonce)
        .executeTakeFirst());
      if (replay) {
        throw new Error('owner_role_transition nonce replay rejected');
      }
    }
    const storedEvent = await storeRoomEventInTransaction(trx, {
      base,
      userId,
      roomId,
      mlsGroupId,
      groupSequence,
      epoch,
      eventKind,
      visibleEventType,
      senderDeviceId,
      recipientDeviceId: requireNullableUuid(data.recipientDeviceId, 'recipientDeviceId'),
      clientEventId,
      mlsMessage: decodeBase64Url('mlsMessage', data.mlsMessage),
      authenticatedData: data.authenticatedData,
      authenticatedDataDecoder: transitionAad
        ? decodeOwnerRoleTransitionAuthenticatedData
        : undefined,
      requireRoomAccessCheck: !cleanupOwnerTransfer
    });
    if (!transitionAad) {
      return storedEvent;
    }
    const transition = transitionAad.transition;
    const transfer = await withPrivateRoomMembershipMutationInTransaction({
      trx,
      transitionId: data.transitionId,
      roomId,
      operationId: transition.nonce,
      operationKind: 'owner_transfer',
      actorUserId: userId,
      actorDeviceId: senderDeviceId,
      evidence: transition,
      fn: (ctx) => transferPrivateRoomOwnershipUnderMembershipLock(ctx, {
        currentOwnerId: transition.priorOwnerUserId,
        successorUserId: transition.successorUserId
      })
    });
    if (Number(transfer.ownerRoleEpoch) !== transition.nextOwnerRoleEpoch) {
      throw new Error('owner_role_transition next epoch does not match locked role mutation');
    }
    const transitionHash = verifiedTransitionProof.transitionHash;
    await withOperationProtectedTableScope({
      reason: 'e2eeDeliveryDb.sendEncryptedRoomProtocolControlEvent.ownerRoleTransitionInsert',
      tables: ['private_room_owner_role_transitions'],
      actions: ['insert']
    }, () => trx
      .insertInto('private_room_owner_role_transitions')
      .values({
        transition_hash: transitionHash,
        room_id: roomId,
        mls_group_id: mlsGroupId,
        event_id: Number(storedEvent.event.eventId),
        prior_owner_user_id: transition.priorOwnerUserId,
        prior_owner_device_id: transition.priorOwnerDeviceId,
        prior_owner_membership_generation: transition.priorOwnerMembershipGeneration,
        prior_owner_role_epoch: transition.priorOwnerRoleEpoch,
        successor_user_id: transition.successorUserId,
        next_owner_role_epoch: transition.nextOwnerRoleEpoch,
        prior_transition_hash: transition.priorTransitionHash,
        nonce: transition.nonce,
        canonical_authenticated_data: transitionAad.bytes,
        detached_signature: verifiedTransitionProof.signature,
        signer_certificate_chain_json: jsonArrayValue(verifiedTransitionProof.signerCertificateChain),
        issued_at: new Date(transition.issuedAt),
        expires_at: new Date(transition.expiresAt),
        created_at: new Date()
      })
      .execute());
    storedEvent.event.ownerRoleTransitionSignature = verifiedTransitionProof.signature;
    storedEvent.event.ownerRoleTransitionSignerCertificateChain = verifiedTransitionProof.signerCertificateChain;
    return { ...storedEvent, ownerTransitionHash: transitionHash };
  });
  return {
    authorityTransition: stored.authorityTransition,
    roomIncarnationId: stored.authorityTransition.roomIncarnationId,
    serverAuthorityRevision: stored.authorityTransition.serverAuthorityRevision,
    expectedTransitionRevision: stored.authorityTransition.transitionRevision,
    serverProfileId: base.serverProfileId,
    event: stored.event,
    postAckFanout: encryptedRoomProtocolControlFanout(base.serverProfileId, stored)
  };
}

function ownMailboxReadWindow(eb, access) {
  const history = Array.from(ROOM_HISTORY_EVENT_KINDS);
  const ended = eb.and([
    eb('member.member_state', '=', 'removed'),
    eb('event.event_kind', 'in', history),
    eb.or([
      eb.and([eb('event.event_kind', '=', 'mls_commit'), sql`event.epoch + 1 < member.removed_epoch`]),
      eb.and([eb('event.event_kind', '=', 'application'), sql`event.epoch < member.removed_epoch`])
    ])
  ]);
  const leaf = eb.or([eb('member.member_state', '=', 'active'), ended]);
  if (access.reason !== 'retained_history') return leaf;
  return eb.and([leaf, eb('event.event_kind', 'in', history)]);
}

export async function getEncryptedRoomHistoryPage({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, ROOM_EVENT_REPLAY_FIELDS, 'e2eeGetEncryptedRoomHistoryPage data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const pageDirection = requireString(data.pageDirection, 'pageDirection');
  if (!['after', 'before', 'latest'].includes(pageDirection)) {
    throw new Error('pageDirection must be after, before, or latest');
  }
  const afterSequence = requireNullableSafeInteger(data.afterSequence, 'afterSequence');
  if (pageDirection === 'latest' && afterSequence !== null) {
    throw new Error('afterSequence must be null for latest history pages');
  }
  if (pageDirection === 'before' && afterSequence === null) {
    throw new Error('afterSequence is required for before history pages');
  }
  const limit = requireSafeInteger(data.limit, 'limit', { min: 1, max: ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT });
  const historyTransactionBuilder = db().transaction();
  const historySnapshotTransaction = isPostgres()
    ? historyTransactionBuilder.setIsolationLevel('repeatable read')
    : historyTransactionBuilder;
  const history = await historySnapshotTransaction.execute(async (trx) => {
    const access = await requireRoomMailboxReadAccess({ userId, roomId, action: 'history', surface: 'e2ee_room_history', queryDb: trx });
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'encrypted room history',
      forUpdate: false
    });
    const deliveredToRequester = (eb) => eb.exists(filterCurrentDeliveryGeneration(eb
      .selectFrom('e2ee_device_mailbox as delivery')
      .select('delivery.event_id')
      .whereRef('delivery.event_id', '=', 'event.event_id')
      .where('delivery.device_id', '=', requesterDeviceId), access));
    let query = trx
      .selectFrom('e2ee_group_events as event')
      .innerJoin('e2ee_room_mls_members as member', (join) => join
        .onRef('member.room_id', '=', 'event.room_id')
        .onRef('member.mls_group_id', '=', 'event.mls_group_id')
        .on('member.device_id', '=', requesterDeviceId))
      .where(eb => ownMailboxReadWindow(eb, access))
      .where((eb) => eb.or([
        eb.and([
          eb('event.epoch', '>=', eb.ref('member.added_epoch')),
          deliveredToRequester(eb)
        ]),
        eb.and([
          eb('event.event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS)),
          eb.or([
            deliveredToRequester(eb),
            eb.exists(importedHistoryTransferEvent(eb, { roomId, userId, requesterDeviceId, access })),
            eb.exists(restoredRecoveryHistoryEvent(eb, { userId, requesterDeviceId }))
          ])
        ])
      ]))
      .selectAll('event')
      .where('event.room_id', '=', roomId)
      .where('event.mls_group_id', '=', decodeBase64Url('mlsGroupId', mlsGroupIdText))
      .where('event.event_kind', 'in', Array.from(ROOM_HISTORY_EVENT_KINDS))
      .limit(limit + 1);
    if (access.reason === 'retained_history') query = query.where(deliveredToRequester);
    query = applyRoomMailboxReadWindow(query, access, 'event.event_id');
    query = withoutUserDeletedMessages(query, userId);
    if (pageDirection === 'before') {
      query = query
        .where('event.group_sequence', '<', afterSequence)
        .orderBy('event.group_sequence', 'desc');
    } else if (pageDirection === 'latest') {
      query = query.orderBy('event.group_sequence', 'desc');
    } else {
      if (afterSequence !== null) {
        query = query.where('event.group_sequence', '>', afterSequence);
      }
      query = query.orderBy('event.group_sequence', 'asc');
    }
    // pageRows stay in QUERY order (desc for latest/before, asc for
    // after). Slicing and byte-budgeting must both run in query order so the
    // page keeps the rows nearest the cursor; the response is ordered exactly
    // once, after budgeting.
    const pageRows = await query.execute();
    // Per-device read state, computed in the same transaction as the page so
    // unreadCount is exact as of the page's newest event. Unread semantics
    // must match getEncryptedRoomUnreadCounts / markEncryptedRoomEventsRead:
    // only message.create rows carry read_at.
    let unreadQuery = trx
      .selectFrom('e2ee_group_events as event')
      .innerJoin('e2ee_device_mailbox as delivery', (join) => join
        .onRef('delivery.event_id', '=', 'event.event_id')
        .on('delivery.device_id', '=', requesterDeviceId))
      // Same pre-membership scoping as getEncryptedRoomUnreadCounts: rows
      // below the device's current added_epoch are undecryptable on this
      // device and must not count as unread.
      .innerJoin('e2ee_room_mls_members as member', (join) => join
        .onRef('member.room_id', '=', 'event.room_id')
        .onRef('member.mls_group_id', '=', 'event.mls_group_id')
        .on('member.device_id', '=', requesterDeviceId)
        .on('member.member_state', '=', 'active'))
      .whereRef('event.epoch', '>=', 'member.added_epoch')
      .select((eb) => eb.fn.count('event.event_id').as('unread_count'))
      .where('event.room_id', '=', roomId)
      .where('event.event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
      .where('event.visible_event_type', 'in', READABLE_APPLICATION_EVENT_TYPES)
      .where('delivery.read_at', 'is', null);
    unreadQuery = withoutUserDeletedMessages(unreadQuery, userId);
    unreadQuery = filterCurrentDeliveryGeneration(unreadQuery, access);
    const unreadRow = await unreadQuery.executeTakeFirst();
    let lastReadQuery = trx
      .selectFrom('e2ee_group_events as event')
      .innerJoin('e2ee_device_mailbox as delivery', (join) => join
        .onRef('delivery.event_id', '=', 'event.event_id')
        .on('delivery.device_id', '=', requesterDeviceId))
      .select(['event.event_id as event_id'])
      .where('event.room_id', '=', roomId)
      .where('event.event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
      .where('event.visible_event_type', 'in', READABLE_APPLICATION_EVENT_TYPES)
      .where('delivery.read_at', 'is not', null)
      .orderBy('event.group_sequence', 'desc')
      .limit(1);
    lastReadQuery = withoutUserDeletedMessages(lastReadQuery, userId);
    lastReadQuery = filterCurrentDeliveryGeneration(lastReadQuery, access);
    const lastReadRow = await lastReadQuery.executeTakeFirst();
    const pageMemberDeviceIds = await listRoomMlsMemberDeviceIdSet(trx, {
      roomId,
      mlsGroupId: decodeBase64Url('mlsGroupId', mlsGroupIdText)
    });
    const identityAuthorityCollector = createIdentityAuthorityCollector();
    const page = await buildByteBudgetedEventPage(trx, pageRows.slice(0, limit), identityAuthorityCollector, pageMemberDeviceIds);
    const events = pageDirection === 'after' ? page.events : page.events.reverse();
    return {
      events,
      undeliverableEvent: page.undeliverableEvent,
      identityAuthorities: identityAuthorityCollector.list(),
      hasMore: pageRows.length > limit || page.truncated,
      readState: {
        lastReadEventId: access.reason !== 'retained_history' && lastReadRow ? String(lastReadRow.event_id) : null,
        unreadCount: access.reason === 'retained_history' ? 0 : Number(unreadRow?.unread_count || 0)
      },
    };
  });
  return {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    requesterDeviceId,
    ...history
  };
}

export async function getRoomSecurityNotices({ userId, data }) {
  assertDeliveryPersistenceReady();
  assertExactObject(data, ROOM_SECURITY_NOTICE_READ_FIELDS, 'e2eeGetRoomSecurityNotices data');
  const serverProfileId = requireString(data.serverProfileId, 'serverProfileId');
  await requireServerProfileIdMatches(serverProfileId);
  const roomId = requireUuid(data.roomId, 'roomId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const afterNoticeId = data.afterNoticeId === null
    ? null
    : requireUuid(data.afterNoticeId, 'afterNoticeId');
  const limit = requireSafeInteger(data.limit, 'limit', { min: 1, max: ROOM_SECURITY_NOTICE_PAGE_LIMIT });
  const rows = await db().transaction().execute(async (trx) => {
    await requireRoomAccess({
      userId,
      roomId,
      action: 'read',
      surface: 'e2ee_room_security_notices',
      queryDb: trx
    });
    await requireTrustedDevice(trx, {
      serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'room security notices',
      forUpdate: false
    });
    let cursor = null;
    if (afterNoticeId !== null) {
      cursor = await trx
        .selectFrom('e2ee_room_security_notices')
        .select(['notice_id', 'created_at'])
        .where('server_profile_id', '=', serverProfileId)
        .where('room_id', '=', roomId)
        .where('notice_id', '=', afterNoticeId)
        .executeTakeFirst();
      if (!cursor) {
        throw createCodedError('E2EE_SECURITY_NOTICE_CURSOR_NOT_FOUND', 'room security notice cursor was not found');
      }
    }
    // Pre-membership scoping: a device that joined the room's MLS
    // group after a replacement rekey finalized never trusted the replaced
    // device in this room, so that notice is pre-join metadata for it. The
    // notice's epoch linkage is the replacement's per-room rekey record;
    // rows without a finalized epoch (in-progress replacement) stay visible.
    let query = trx
      .selectFrom('e2ee_room_security_notices as notice')
      .innerJoin('e2ee_room_mls_members as member', (join) => join
        .onRef('member.room_id', '=', 'notice.room_id')
        .on('member.device_id', '=', requesterDeviceId)
        .on('member.member_state', '=', 'active'))
      .leftJoin('e2ee_identity_replacement_rooms as replacement_room', (join) => join
        .onRef('replacement_room.replacement_id', '=', 'notice.replacement_id')
        .onRef('replacement_room.room_id', '=', 'notice.room_id'))
      .where(sql`(
        COALESCE(replacement_room.remove_epoch, replacement_room.join_epoch) IS NULL
        OR COALESCE(replacement_room.remove_epoch, replacement_room.join_epoch) >= member.added_epoch
      )`)
      .selectAll('notice')
      .where('notice.server_profile_id', '=', serverProfileId)
      .where('notice.room_id', '=', roomId)
      .orderBy('notice.created_at', 'asc')
      .orderBy('notice.notice_id', 'asc')
      .limit(limit + 1);
    if (cursor !== null) {
      query = query.where(sql`
        (
          notice.created_at > ${cursor.created_at}
          OR (notice.created_at = ${cursor.created_at} AND notice.notice_id > ${afterNoticeId})
        )
      `);
    }
    return await query.execute();
  });
  return {
    serverProfileId,
    roomId,
    requesterDeviceId,
    notices: rows.slice(0, limit).map(mapRoomSecurityNoticeRow),
    hasMore: rows.length > limit
  };
}

export async function recordChatMessageUserDeletion({ userId, roomId, messageId }) {
  assertDeliveryPersistenceReady();
  const normalizedRoomId = requireUuid(roomId, 'roomId');
  const normalizedMessageId = requireString(messageId, 'messageId');
  if (!/^[0-9]+$/.test(normalizedMessageId)) {
    throw new Error('messageId must be a conversation event id');
  }
  await requireRoomAccess({ userId, roomId: normalizedRoomId, action: 'read', surface: 'chat_message_user_deletion' });
  await db().transaction().execute(async trx => {
    const eventTarget = await trx
      .selectFrom('e2ee_group_events')
      .select('event_id')
      .where('event_id', '=', Number(normalizedMessageId))
      .where('room_id', '=', normalizedRoomId)
      .where('event_kind', '=', 'application')
      .where('visible_event_type', '=', 'message.create')
      .$call(lockForUpdate)
      .executeTakeFirst();
    let target = eventTarget;
    if (!target) {
      target = await trx
        .selectFrom('chat_messages')
        .select('id')
        .where('id', '=', Number(normalizedMessageId))
        .where('room_id', '=', normalizedRoomId)
        .where('forum_thread_id', 'is not', null)
        .executeTakeFirst();
    }
    if (!target) {
      throw createCodedError('CHAT_DELETE_FOR_ME_TARGET_NOT_FOUND', 'deleteMessageForMe target message was not found in this room conversation');
    }
    await trx
      .insertInto('chat_message_user_deletions')
      .values({ user_id: userId, room_id: normalizedRoomId, message_id: normalizedMessageId })
      .onConflict((oc) => oc.doNothing())
      .execute();
    if (eventTarget) {
      await trx.deleteFrom('e2ee_recovery_history_records').where('user_id', '=', userId).where('event_id', '=', Number(normalizedMessageId)).execute();
    }
  });
  return {
    messageId: normalizedMessageId,
    roomId: normalizedRoomId
  };
}

export async function getEncryptedRoomCatchUpPage({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, ROOM_CATCH_UP_PAGE_FIELDS, 'e2eeGetEncryptedRoomCatchUpPage data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const replacementId = requireNullableUuid(data.replacementId, 'replacementId');
  const fromEpoch = requireSafeInteger(data.fromEpoch, 'fromEpoch', { min: 0 });
  const throughEpoch = requireSafeInteger(data.throughEpoch, 'throughEpoch', { min: fromEpoch });
  const afterSequence = requireNullableSafeInteger(data.afterSequence, 'afterSequence');
  const limit = requireSafeInteger(data.limit, 'limit', { min: 1, max: ENCRYPTED_ROOM_HISTORY_PAGE_LIMIT });
  const transactionBuilder = db().transaction();
  const snapshotTransaction = isPostgres() ? transactionBuilder.setIsolationLevel('repeatable read') : transactionBuilder;
  return await snapshotTransaction.execute(async (trx) => {
    const cleanupAccess = await resolvePendingAccountDeletionRoomTask({
      userId,
      roomId,
      actions: ['owner_transfer'],
      database: trx
    });
    const access = cleanupAccess || await requireRoomMailboxReadAccess({
      userId,
      roomId,
      action: 'history',
      surface: 'e2ee_room_catch_up',
      queryDb: trx
    });
    if (replacementId === null) {
      await requireTrustedDevice(trx, { serverProfileId: base.serverProfileId, userId, deviceId: requesterDeviceId, purpose: 'encrypted room catch-up', forUpdate: false });
    } else {
      const replacement = await requireReplacementPendingDevice(trx, {
        serverProfileId: base.serverProfileId, userId, deviceId: requesterDeviceId, replacementId, roomId,
        expectedStates: ['join_committed', 'notice_stored']
      });
      if (replacement.mlsGroupIdText !== mlsGroupIdText) {
        throw createCodedError('E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'active identity replacement room was not found');
      }
    }
    const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
    if (access.reason === 'retained_history') {
      const boundary = await trx.selectFrom('e2ee_group_events').select('epoch')
        .where('event_id', '=', access.retainedHistoryEndEventId).where('mls_group_id', '=', mlsGroupId).executeTakeFirst();
      if (!boundary) return {
        serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText, requesterDeviceId,
        events: [], identityAuthorities: [], hasMore: false, undeliverableEvent: null, latestEpoch: throughEpoch
      };
      if (throughEpoch > Number(boundary.epoch)) {
        throw createCodedError('E2EE_ROOM_CATCH_UP_EPOCH_AHEAD', 'catch-up throughEpoch is ahead of the retained room history epoch');
      }
    }
    const groupRow = await trx
      .selectFrom('e2ee_conversation_groups')
      .selectAll()
      .where('room_id', '=', roomId)
      .where('mls_group_id', '=', mlsGroupId)
      .executeTakeFirst();
    if (!groupRow) {
      throw new Error('room conversation MLS group was not found');
    }
    if (throughEpoch > Number(groupRow.epoch)) {
      throw createCodedError('E2EE_ROOM_CATCH_UP_EPOCH_AHEAD', 'catch-up throughEpoch is ahead of the room MLS group epoch');
    }
    let query = trx
      .selectFrom('e2ee_group_events as event')
      .innerJoin('e2ee_device_mailbox as delivery', (join) => join
        .onRef('delivery.event_id', '=', 'event.event_id')
        .on('delivery.device_id', '=', requesterDeviceId))
      .innerJoin('e2ee_room_mls_members as member', (join) => join
        .onRef('member.room_id', '=', 'event.room_id')
        .onRef('member.mls_group_id', '=', 'event.mls_group_id')
        .on('member.device_id', '=', requesterDeviceId))
      .where(eb => ownMailboxReadWindow(eb, access))
      .whereRef('event.epoch', '>=', 'member.added_epoch')
      .selectAll('event')
      .where('event.room_id', '=', roomId)
      .where('event.mls_group_id', '=', mlsGroupId)
      .where('event.event_kind', 'in', Array.from(ROOM_CATCH_UP_EVENT_KINDS))
      .where('event.epoch', '>=', fromEpoch)
      .where('event.epoch', '<=', throughEpoch)
      .orderBy('event.group_sequence', 'asc')
      .limit(limit + 1);
    if (afterSequence !== null) query = query.where('event.group_sequence', '>', afterSequence);
    query = applyRoomMailboxReadWindow(query, access, 'event.event_id');
    query = withoutUserDeletedMessages(query, userId);
    query = filterCurrentDeliveryGeneration(query, access);
    const rows = await query.execute();
    const memberDeviceIds = await listRoomMlsMemberDeviceIdSet(trx, { roomId, mlsGroupId });
    const collector = createIdentityAuthorityCollector();
    const page = await buildByteBudgetedEventPage(trx, rows.slice(0, limit), collector, memberDeviceIds);
    return {
      serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText, requesterDeviceId,
      events: page.events, identityAuthorities: collector.list(), hasMore: rows.length > limit || page.truncated,
      undeliverableEvent: page.undeliverableEvent,
      latestEpoch: access.reason === 'retained_history' ? throughEpoch : Number(groupRow.epoch)
    };
  });
}

export async function sendEphemeralRoomEvent({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, ROOM_EPHEMERAL_EVENT_FIELDS, 'e2eeSendEphemeralRoomEvent data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const senderDeviceId = requireUuid(data.senderDeviceId, 'senderDeviceId');
  const epoch = requireSafeInteger(data.epoch, 'epoch');
  const visibleEventType = requireString(data.visibleEventType, 'visibleEventType');
  const ciphertext = requireBoundedBase64Url(
    data.ciphertext,
    'ciphertext',
    ENCRYPTED_ROOM_EVENT_MAX_PAYLOAD_BYTES
  );
  const authenticatedData = requireBoundedBase64Url(
    data.authenticatedData,
    'authenticatedData',
    ENCRYPTED_ROOM_EVENT_MAX_AUTHENTICATED_DATA_BYTES
  );
  const queryDb = db();
  const access = await requireRoomAccess({
    userId,
    roomId,
    action: 'send',
    surface: 'e2ee_room_ephemeral_event',
    queryDb
  });
  const senderMembershipGeneration = deliveryMembershipGeneration(access);
  await requireRoomConversation(queryDb, { roomId });
  const mlsGroupId = decodeBase64Url('mlsGroupId', mlsGroupIdText);
  const group = await queryDb
    .selectFrom('e2ee_conversation_groups')
    .selectAll()
    .where('room_id', '=', roomId)
    .where('mls_group_id', '=', mlsGroupId)
    .executeTakeFirst();
  if (!group) {
    throw new Error('room conversation MLS group was not found');
  }
  if (Number(group.epoch) !== epoch) {
    const error = createCodedError('E2EE_GROUP_EPOCH_CONFLICT', 'epoch does not match the current group epoch');
    error.details = { latestSequence: Number(group.latest_sequence), epoch: Number(group.epoch) };
    throw error;
  }
  if (await roomHasAccessRevokedLeafInTransaction(queryDb, { roomId })) {
    throw createCodedError('E2EE_ROOM_LEAF_REMOVAL_PENDING', 'room sends wait for a revoked member leaf removal');
  }
  await requireActiveRoomMlsDevice(queryDb, { roomId, mlsGroupId, userId, deviceId: senderDeviceId });
  const devices = await deliveryDevicesForEvent(queryDb, {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId,
    eventEpoch: epoch
  });
  const event = {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    epoch,
    eventKind: ROOM_EPHEMERAL_EVENT_KIND,
    visibleEventType,
    senderUserId: String(userId),
    senderDeviceId,
    ciphertext,
    authenticatedData,
    createdAt: new Date().toISOString()
  };
  const currentAccess = await requireRoomAccess({
    userId,
    roomId,
    action: 'send',
    surface: 'e2ee_room_ephemeral_event',
    queryDb
  });
  requireCurrentPrivateRoomMembershipGeneration(
    currentAccess,
    senderMembershipGeneration,
    'encrypted room ephemeral event sender'
  );
  return {
    serverProfileId: base.serverProfileId,
    roomId,
    mlsGroupId: mlsGroupIdText,
    senderDeviceId,
    postAckFanout: [{
      event: 'e2eeEphemeralRoomEvent',
      targets: devices.filter((device) => device.liveFanout && device.deviceId !== senderDeviceId),
      data: {
        serverProfileId: event.serverProfileId,
        event
      }
    }]
  };
}

const ROOM_OWNER_AUTHORITY_READ_FIELDS = Object.freeze([...BASE_CONTRACT_FIELDS, 'roomId', 'mlsGroupId', 'requesterDeviceId']);

export async function getRoomOwnerAuthority({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, ROOM_OWNER_AUTHORITY_READ_FIELDS, 'e2eeGetRoomOwnerAuthority data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const mlsGroupIdText = requireBase64Url(data.mlsGroupId, 'mlsGroupId');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  const transactionBuilder = db().transaction();
  const snapshotTransaction = isPostgres() ? transactionBuilder.setIsolationLevel('repeatable read') : transactionBuilder;
  const authority = await snapshotTransaction.execute(async (trx) => {
    const cleanupAccess = await resolvePendingAccountDeletionRoomTask({ userId, roomId, actions: ['owner_transfer'], database: trx });
    if (!cleanupAccess) await requireRoomAccess({ userId, roomId, action: 'read', surface: 'e2ee_room_owner_authority', queryDb: trx });
    await requireTrustedDevice(trx, { serverProfileId: base.serverProfileId, userId, deviceId: requesterDeviceId, purpose: 'room owner authority read', forUpdate: false });
    const group = await trx.selectFrom('e2ee_conversation_groups').select('room_id')
      .where('room_id', '=', roomId).where('mls_group_id', '=', decodeBase64Url('mlsGroupId', mlsGroupIdText)).executeTakeFirst();
    if (!group) throw createCodedError('PRIVATE_ROOM_OWNER_AUTHORITY_CHAIN_GROUP_MISMATCH', 'owner authority read names another MLS group');
    return await withOperationProtectedTableScope({
      reason: 'e2eeDeliveryDb.getRoomOwnerAuthority',
      tables: ['private_room_members', 'private_room_owner_role_transitions'], actions: ['select']
    }, async () => {
      const owner = await trx.selectFrom('private_room_members')
        .select(['user_id', 'membership_generation', 'owner_role_epoch'])
        .where('room_id', '=', roomId).where('role', '=', 'owner')
        .where('membership_lifecycle_state', '=', 'active').executeTakeFirst();
      return {
        owner: owner ? { userId: String(owner.user_id), membershipGeneration: Number(owner.membership_generation), ownerRoleEpoch: Number(owner.owner_role_epoch) } : null,
        ownerAuthorityChain: await loadOwnerAuthorityChain(trx, { roomId, mlsGroupId: mlsGroupIdText })
      };
    });
  });
  return { serverProfileId: base.serverProfileId, roomId, mlsGroupId: mlsGroupIdText, requesterDeviceId, ...authority };
}

export async function markEncryptedRoomEventsRead({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'roomId',
    'readerDeviceId',
    'eventIds'
  ], 'e2eeMarkEncryptedRoomEventsRead data');
  const roomId = requireUuid(data.roomId, 'roomId');
  const readerDeviceId = requireUuid(data.readerDeviceId, 'readerDeviceId');
  if (!Array.isArray(data.eventIds) || data.eventIds.length === 0 || data.eventIds.length > 500) {
    throw new Error('eventIds must contain between 1 and 500 entries');
  }
  const eventIds = Array.from(new Set(data.eventIds.map((eventId, index) => requireSafeInteger(eventId, `eventIds[${index}]`, { min: 1 }))));
  let readAt = null;
  let readerMembershipGeneration = null;
  await runAuthorityWriteTransaction(async (trx) => {
    const access = await requireRoomAccess({ userId, roomId, action: 'mark_read', surface: 'e2ee_room_read', queryDb: trx });
    readerMembershipGeneration = access.policy?.roomIsPrivate === true ? Number(access.policy.membershipGeneration) : null;
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: readerDeviceId,
      purpose: 'encrypted room read'
    });
    let targetQuery = trx
      .selectFrom('e2ee_group_events as event')
      .innerJoin('e2ee_device_mailbox as delivery', (join) => join
        .onRef('delivery.event_id', '=', 'event.event_id')
        .on('delivery.device_id', '=', readerDeviceId))
      .innerJoin('e2ee_room_mls_members as member', (join) => join
        .onRef('member.room_id', '=', 'event.room_id')
        .onRef('member.mls_group_id', '=', 'event.mls_group_id')
        .on('member.device_id', '=', readerDeviceId)
        .on('member.member_state', '=', 'active'))
      .select(['event.event_id as event_id', 'event.group_sequence as group_sequence'])
      .where('event.server_profile_id', '=', base.serverProfileId)
      .where('event.room_id', '=', roomId)
      .where('event.event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
      .where('event.visible_event_type', 'in', READABLE_APPLICATION_EVENT_TYPES)
      .whereRef('event.epoch', '>=', 'member.added_epoch')
      .where('event.event_id', 'in', eventIds);
    targetQuery = filterCurrentDeliveryGeneration(targetQuery, access);
    const targets = await targetQuery.execute();
    if (targets.length !== eventIds.length) {
      throw createCodedError('E2EE_READ_TARGET_STALE', 'eventIds must reference readable room application events');
    }
    const maxSequence = Math.max(...targets.map((target) => Number(target.group_sequence)));
    let readEventsQuery = trx
      .selectFrom('e2ee_group_events as event')
      .innerJoin('e2ee_device_mailbox as delivery', (join) => join
        .onRef('delivery.event_id', '=', 'event.event_id')
        .on('delivery.device_id', '=', readerDeviceId))
      .innerJoin('e2ee_room_mls_members as member', (join) => join
        .onRef('member.room_id', '=', 'event.room_id')
        .onRef('member.mls_group_id', '=', 'event.mls_group_id')
        .on('member.device_id', '=', readerDeviceId)
        .on('member.member_state', '=', 'active'))
      .select(['event.event_id as event_id'])
      .where('event.server_profile_id', '=', base.serverProfileId)
      .where('event.room_id', '=', roomId)
      .where('event.event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
      .where('event.visible_event_type', 'in', READABLE_APPLICATION_EVENT_TYPES)
      .whereRef('event.epoch', '>=', 'member.added_epoch')
      .where('delivery.read_at', 'is', null)
      .where('event.group_sequence', '<=', maxSequence);
    readEventsQuery = filterCurrentDeliveryGeneration(readEventsQuery, access);
    const readEvents = await readEventsQuery.execute();
    const readAtDate = new Date();
    readAt = readAtDate.toISOString();
    for (const row of readEvents) {
      let update = trx
        .updateTable('e2ee_device_mailbox')
        .set({ read_at: readAtDate })
        .where('event_id', '=', Number(row.event_id))
        .where('device_id', '=', readerDeviceId)
        .where('read_at', 'is', null);
      if (readerMembershipGeneration !== null) {
        update = update.where('membership_generation', '=', readerMembershipGeneration);
      }
      await update.execute();
    }
  });
  const payload = {
    serverProfileId: base.serverProfileId,
    roomId,
    readerDeviceId,
    eventIds,
    readAt
  };
  await broadcastE2eeRoomEventToDevice({
    roomId,
    userId,
    deviceId: readerDeviceId,
    membershipGeneration: readerMembershipGeneration,
    event: 'e2eeEncryptedRoomEventsRead',
    data: payload
  });
  return payload;
}

export async function getEncryptedRoomUnreadCounts({ userId, data }) {
  assertDeliveryPersistenceReady();
  const base = await normalizeBaseContract(data, [
    ...BASE_CONTRACT_FIELDS,
    'requesterDeviceId',
    'roomIds'
  ], 'e2eeGetEncryptedRoomUnreadCounts data');
  const requesterDeviceId = requireUuid(data.requesterDeviceId, 'requesterDeviceId');
  if (!Array.isArray(data.roomIds) || data.roomIds.length === 0 || data.roomIds.length > 200) {
    throw new Error('roomIds must contain between 1 and 200 entries');
  }
  const roomIds = Array.from(new Set(data.roomIds.map((roomId, index) => requireUuid(roomId, `roomIds[${index}]`))));
  const counts = await db().transaction().execute(async (trx) => {
    await requireTrustedDevice(trx, {
      serverProfileId: base.serverProfileId,
      userId,
      deviceId: requesterDeviceId,
      purpose: 'encrypted room unread counts',
      forUpdate: false
    });
    const output = {};
    for (const roomId of roomIds) {
      let access = null;
      try {
        access = await requireRoomAccess({ userId, roomId, action: 'unread', surface: 'e2ee_room_unread', queryDb: trx });
      } catch (error) {
        if (error?.code !== 'CONVERSATION_ACCESS_DENIED') {
          throw error;
        }
        output[roomId] = 0;
        continue;
      }
      let unreadQuery = trx
        .selectFrom('e2ee_group_events as event')
        .innerJoin('e2ee_device_mailbox as delivery', (join) => join
          .onRef('delivery.event_id', '=', 'event.event_id')
          .on('delivery.device_id', '=', requesterDeviceId))
        .innerJoin('e2ee_room_mls_members as member', (join) => join
          .onRef('member.room_id', '=', 'event.room_id')
          .onRef('member.mls_group_id', '=', 'event.mls_group_id')
          .on('member.device_id', '=', requesterDeviceId)
          .on('member.member_state', '=', 'active'))
        .whereRef('event.epoch', '>=', 'member.added_epoch')
        .select((eb) => eb.fn.count('event.event_id').as('unread_count'))
        .where('event.room_id', '=', roomId)
        .where('event.event_kind', 'in', Array.from(USER_VISIBLE_APPLICATION_EVENT_KINDS))
        // Unread semantics match the markEncryptedRoomEventsRead sweep, which
        // only ever sets read_at on READABLE_APPLICATION_EVENT_TYPES base rows
        // (messages and polls): mutation events (edits, reactions, poll votes,
        // deletes) must not count as unread messages.
        .where('event.visible_event_type', 'in', READABLE_APPLICATION_EVENT_TYPES)
        .where('delivery.read_at', 'is', null);
      unreadQuery = withoutUserDeletedMessages(unreadQuery, userId);
      unreadQuery = filterCurrentDeliveryGeneration(unreadQuery, access);
      const row = await unreadQuery.executeTakeFirst();
      output[roomId] = Number(row?.unread_count || 0);
    }
    return output;
  });
  return {
    serverProfileId: base.serverProfileId,
    requesterDeviceId,
    counts
  };
}

export {
  READABLE_APPLICATION_EVENT_TYPES,
  ROOM_HISTORY_EVENT_KINDS,
  ROOM_SECURITY_NOTICE_PAGE_LIMIT,
  ROOM_EVENT_REPLAY_FIELDS,
  ROOM_SECURITY_NOTICE_READ_FIELDS,
  ROOM_CATCH_UP_PAGE_FIELDS,
  ROOM_EPHEMERAL_EVENT_FIELDS,
  ROOM_EPHEMERAL_EVENT_KIND,
  roundedTimingMs,
  createE2eeSendTimingCollector,
  createIdentityAuthorityCollector,
  buildByteBudgetedEventPage,
};

const SATISFIED_EXECUTION_KINDS = Object.freeze(['room_enrollment_satisfied', 'room_device_remove_satisfied', 'room_drain_remove_satisfied']);
import { isoTimestamp, normalizeDate } from './serverDateTime.js';
import crypto from 'node:crypto';
import { sql } from 'kysely';
import { isPostgres } from './kyselyDb.js';
import { getServerProfileIdInTransaction } from './e2eeServerProfileDb.js';
import { runAuthorityWriteTransaction, assertAuthorityWriteTransaction, afterAuthorityCommit, beforeAuthorityCommit, isTemporaryAuthorityWriteFailure } from './e2eeDelivery/transactionInfra.js';
import { peerConnections, isSocketOpen } from './mediasoup/peerManager.js';
import { sendSocketMessage } from './socketMessageUtils.js';
import { assertAuthorityTransitionRequest, assertAuthorityBaseline, ROOM_AUTHORITY_HELD_TURN_LIFETIME_MS, ROOM_CAPTURE_CANCEL_REASONS } from '../../shared/roomAuthorityTransitionContract.mjs';
import { assertRoomAuthorityPreparation, assertRoomAuthorityPreparedTarget, assertRoomAuthorityReceipt, ROOM_MLS_MEMBERSHIP_REQUIRED_CODE } from '../../shared/e2eeDeliveryContract.mjs';
import { canonicalAuthorityJson } from '../../shared/authorityValueContract.mjs';
import { logAuthorityDecisionAfterCommit, logAuthorityDecisionNow, dbTime } from './authorityDecisionLog.js';
import { recordRoomAuthorityHeadInTransaction } from './roomAuthorityHeads.js';
import Logger from './Logger.js';
import { isExpectedSocketHandlerError } from './socketHandlers/base/expectedErrors.js';

const logger = new Logger('RoomAuthorityTransitions');

const liveStates = ['queued', 'held', 'prepared', 'sealed'];
const heldStates = ['held', 'prepared', 'sealed'];
const terminalStates = ['committed', 'rejected', 'cancelled', 'expired'];
const stateTransitions = Object.freeze({ held: 'grant', prepared: 'prepare', sealed: 'seal', committed: 'commit', cancelled: 'cancel', rejected: 'reject', expired: 'expire' });
const HELD_TURN_LIFETIME_MS = ROOM_AUTHORITY_HELD_TURN_LIFETIME_MS;
const SCHEDULER_WAKE_CAUSES = Object.freeze(['enqueue', 'terminal', 'revision', 'reservation', 'expiry']);
const SCHEDULER_WAKE_FINALIZER = 'room-authority-scheduler-wake';
const advancedRooms = new WeakMap();
const previousAuthorityScopes = new WeakMap();
const schedulerWakes = new WeakMap();
const pushedTurns = new WeakMap();
const parkedSequenceReservations = new Map();
const parkedFirstRooms = new Set();
const deferredReservationWakes = new Map();
const terminalDrainRooms = new WeakMap();
const SEQUENCE_SLOT_BLOCKER = Symbol('room-sequence-slot-blocker');
export const ROOM_SEQUENCE_RESERVATION_ABANDONED = Object.freeze({ abandoned: 'connection_closed' });
let expiryOwner = null;
let expiryRetirement = null;
const AUTHORITY_EXPIRY_RETRY_DELAYS_MS = Object.freeze([1000, 4000, 15000, 30000]);
function previousRoomAuthorityScopeInTransaction(trx, roomId) { return previousAuthorityScopes.get(trx)?.get(roomId) ?? null; }
let runtimeId = null;
let assertRuntime = null;
function fault(suffix, message) { return Object.assign(new Error(message), { code: `E2EE_AUTHORITY_TRANSITION_${suffix}` }); }
function terminalFault(row, suffix, message) { return Object.assign(fault(suffix, message), { details: { reason: row.terminal_reason, stage: row.terminal_stage } }); }
function decode(value) { return typeof value === 'string' ? JSON.parse(value) : value; }
function fingerprint(value) { const { expectedTransitionRevision: _expectedTransitionRevision, ...body } = value; return crypto.createHash('sha256').update(canonicalAuthorityJson(body)).digest('hex'); }
export function assertRoomAuthorityRuntime() { if (!runtimeId || !assertRuntime) throw fault('UNRESOLVED', 'Authority runtime is not initialized'); assertRuntime(); }
export function isRoomAuthorityRuntimeUninitialized() { return runtimeId === null && assertRuntime === null; }
async function clock(trx) { const query = isPostgres() ? sql`SELECT clock_timestamp() AS current_time` : sql`SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS current_time`; const result = await query.execute(trx); return new Date(result.rows[0].current_time); }
export { clock as authorityClockInTransaction };
function selectTurns(trx) { return trx.selectFrom('e2ee_room_authority_transitions').selectAll().select([sql`CAST(ticket AS TEXT)`.as('ticket'), sql`CAST(transition_revision AS TEXT)`.as('transition_revision'), sql`CAST(server_authority_revision AS TEXT)`.as('server_authority_revision')]); }
function rowValue(row) { if (!row) return null; for (const key of ['target', 'baseline', 'preparation', 'prepared_target', 'accepted_receipt', 'accepted_recipients']) if (row[key] !== null) row[key] = decode(row[key]); return { ...row, transitionId: row.transition_id, operationId: row.operation_id, transitionRevision: row.transition_revision }; }
async function load(trx, operationId) { return rowValue(await selectTurns(trx).where('operation_id', '=', operationId).executeTakeFirst()); }
function connection(userId, socket, deviceId) {
  if (!socket || socket.e2eeUserId !== userId || socket.e2eeDeviceId !== deviceId || !socket.id || peerConnections.get(socket.id)?.socket !== socket || !isSocketOpen(socket)) throw fault('OWNER_MISMATCH', 'Authority request requires its original authenticated connection');
  return socket.id;
}
const authorityRequestDeviceFields = Object.freeze(['requesterDeviceId', 'creatorDeviceId', 'joinerDeviceId', 'committerDeviceId', 'senderDeviceId']);
function owner(row, userId, socket, data, executorOnly = false) {
  if (row.server_profile_id !== data.serverProfileId) throw fault('OWNER_MISMATCH', 'Authority request profile mismatch');
  const connectionId = connection(userId, socket, socket.e2eeDeviceId);
  for (const field of authorityRequestDeviceFields) {
    if (Object.hasOwn(data, field) && data[field] !== socket.e2eeDeviceId) throw fault('OWNER_MISMATCH', 'Authority request device mismatch');
  }
  const initiator = row.initiator_user_id === userId && row.initiator_device_id === socket.e2eeDeviceId && row.initiator_connection_id === connectionId;
  const executor = row.executor_user_id === userId && row.executor_device_id === socket.e2eeDeviceId && row.executor_connection_id === connectionId;
  if (!(executor || (!executorOnly && initiator))) throw fault('OWNER_MISMATCH', 'Authority transition belongs to another connection');
}
function turnFields(row) {
  return { roomId: row.room_id, operationId: row.operation_id, transitionId: row.transition_id, ticket: row.ticket, state: row.state, intentKind: row.intent_kind, executionKind: row.execution_kind, roomIncarnationId: row.room_incarnation_id, serverAuthorityRevision: row.server_authority_revision, transitionRevision: row.transition_revision, initiatorDeviceId: row.initiator_device_id, executorDeviceId: row.executor_device_id };
}
function refuseTurn(row, error, decidedAt) {
  logAuthorityDecisionNow('refused', { event: 'turn_refused', code: error.code, message: error.message, reason: error.details?.reason ?? null, dbNow: dbTime(decidedAt), ...turnFields(row) });
  return error;
}
async function cas(trx, row, changes, decidedAt) {
  const result = await trx.updateTable('e2ee_room_authority_transitions').set({ ...changes, transition_revision: sql`transition_revision + 1` })
    .where('transition_id', '=', row.transition_id).where('state', '=', row.state).where('transition_revision', '=', row.transition_revision)
    .where('transition_revision', '<', '9223372036854775807').executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) throw refuseTurn(row, fault('REVISION_MISMATCH', 'Authority compare-and-swap failed'), decidedAt);
  const next = await load(trx, row.operation_id);
  pushTurnAfterCommit(trx, next);
  if (terminalStates.includes(changes.state)) wakeRoomAuthorityQueueInTransaction(trx, { roomId: next.room_id, cause: 'terminal' });
  if (changes.state === 'held') armAuthorityExpiryAfterCommit(trx, { expiresAt: next.expires_at, dbNow: decidedAt });
  logAuthorityDecisionAfterCommit(trx, { event: 'turn_state', transition: stateTransitions[changes.state], from: row.state, reason: next.terminal_reason, stage: next.terminal_stage, dbNow: dbTime(decidedAt), ...turnFields(next) });
  return next;
}
export async function ensureRoomAuthorityScopeInTransaction(trx, { roomId, serverProfileId = null }) {
  assertAuthorityWriteTransaction(trx);
  const profile = serverProfileId || await getServerProfileIdInTransaction(trx);
  const created = await trx.insertInto('e2ee_room_authority_scopes').values({ server_profile_id: profile, room_id: roomId, room_incarnation_id: crypto.randomUUID(), authority_revision: '0', next_ticket: '0' })
    .onConflict(oc => oc.columns(['server_profile_id', 'room_id']).doNothing()).returning('room_incarnation_id').executeTakeFirst();
  if (created) logAuthorityDecisionAfterCommit(trx, { event: 'scope_created', roomId, serverProfileId: profile, roomIncarnationId: created.room_incarnation_id, serverAuthorityRevision: '0' });
  const scope = await trx.selectFrom('e2ee_room_authority_scopes').selectAll().select([sql`CAST(authority_revision AS TEXT)`.as('authority_revision'), sql`CAST(next_ticket AS TEXT)`.as('next_ticket')]).where('server_profile_id', '=', profile).where('room_id', '=', roomId).executeTakeFirstOrThrow();
  assertLiveScope(scope);
  return scope;
}
function assertLiveScope(scope) {
  if (scope?.retired_at == null) return;
  logAuthorityDecisionNow('refused', { event: 'turn_refused', code: 'E2EE_ROOM_AUTHORITY_RETIRED', roomId: scope.room_id, roomIncarnationId: scope.room_incarnation_id });
  throw Object.assign(new Error('Room authority is retired'), { code: 'E2EE_ROOM_AUTHORITY_RETIRED', details: { roomId: scope.room_id } });
}
async function assertLiveRoom(trx, roomId) {
  assertLiveScope(await trx.selectFrom('e2ee_room_authority_scopes').selectAll().where('room_id', '=', roomId).executeTakeFirst());
}
async function expireTurnAttempts(trx, row) {
  for (const table of ['e2ee_conversation_create_attempts', 'e2ee_conversation_external_join_attempts']) {
    await trx.updateTable(table).set({ attempt_status: 'expired', expired_at: await clock(trx), updated_at: await clock(trx) })
      .where('authority_transition_id', '=', row.transition_id).where('attempt_status', '=', 'prepared').execute();
  }
}
async function terminalize(trx, row, state, reason, stage, now) {
  if (terminalStates.includes(row.state)) return row;
  await expireTurnAttempts(trx, row);
  return await cas(trx, row, { state, terminal_reason: reason, terminal_stage: stage, terminal_at: now }, now);
}
async function rearmLeafRemovals(trx, rows) {
  const roomIds = [...new Set(rows.filter(row => ['room_device_remove', 'room_drain_remove'].includes(row.intent_kind)).map(row => row.room_id))];
  if (roomIds.length === 0) return;
  const { schedulePendingRoomLeafRemovalPublication } = await import('./e2eeDelivery/deviceLeafRemoval.js');
  schedulePendingRoomLeafRemovalPublication(trx, { roomIds });
}
async function project(trx, row, { userId, socket } = {}) {
  const result = { serverProfileId: row.server_profile_id, operationId: row.operation_id, transitionId: row.transition_id, roomId: row.room_id, roomIncarnationId: row.room_incarnation_id, transitionRevision: row.transition_revision, serverAuthorityRevision: row.server_authority_revision, ticket: row.ticket, intentKind: row.intent_kind, executionKind: row.execution_kind, state: row.state, expiresAt: row.expires_at === null ? null : isoTimestamp(row.expires_at, 'authority turn expiresAt') };
  if (heldStates.includes(row.state)) {
    result.executor = { userId: row.executor_user_id, deviceId: row.executor_device_id, connectionId: row.executor_connection_id };
    result.baseline = row.baseline;
    if (row.state !== 'held') result.preparation = row.preparation;
    if (row.state === 'sealed') result.preparedTarget = row.prepared_target;
  } else if (row.state === 'committed') {
    let acceptedReceipt = row.accepted_receipt;
    if (socket) {
      const { projectCommittedRoomAuthorityApplicationInTransaction } = await import('./e2eeDelivery/mlsLifecycleKernel.js');
      acceptedReceipt = await projectCommittedRoomAuthorityApplicationInTransaction(trx, { row, userId, socket });
    }
    const ownsOutcome = socket && (userId === row.initiator_user_id && socket.e2eeDeviceId === row.initiator_device_id
      || userId === row.executor_user_id && socket.e2eeDeviceId === row.executor_device_id);
    Object.assign(result, { preparedTarget: ownsOutcome ? row.prepared_target : null, acceptedReceipt, terminalAt: isoTimestamp(row.terminal_at, 'authority turn terminalAt') });
  } else if (terminalStates.includes(row.state)) Object.assign(result, { reason: row.terminal_reason, stage: row.terminal_stage, terminalAt: isoTimestamp(row.terminal_at, 'authority turn terminalAt') });
  return result;
}
async function notify(rows) {
  assertRoomAuthorityRuntime();
  for (const row of rows) {
    const recipients = new Set([row.initiator_connection_id, row.executor_connection_id].filter(Boolean));
    for (const [connectionId, peer] of peerConnections) {
      if (peer.socket?.e2eeUserId === row.initiator_user_id && peer.socket.e2eeDeviceId === row.initiator_device_id) recipients.add(connectionId);
    }
    for (const connectionId of recipients) {
      const socket = peerConnections.get(connectionId)?.socket;
      if (socket && isSocketOpen(socket)) await sendSocketMessage(socket, { event: 'e2eeAuthorityTransitionChanged', data: { serverProfileId: row.server_profile_id, operationId: row.operation_id, transitionId: row.transition_id, transitionRevision: row.transition_revision } });
    }
  }
}
function pushTurnAfterCommit(trx, row) {
  let rows = pushedTurns.get(trx);
  if (!rows) {
    rows = new Map();
    pushedTurns.set(trx, rows);
    afterAuthorityCommit(trx, () => {
      const pushed = [...rows.values()];
      void notify(pushed).catch(error => {
        logger.error('Room authority turn push failed after commit', { transitionIds: pushed.map(turn => turn.transition_id), error: error?.message || String(error) });
      });
    });
  }
  rows.set(row.transition_id, row);
}
export function wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause }) {
  assertAuthorityWriteTransaction(trx);
  if (!SCHEDULER_WAKE_CAUSES.includes(cause)) throw new Error(`Unknown room authority scheduler wake cause ${String(cause)}`);
  let wakes = schedulerWakes.get(trx);
  if (!wakes) {
    wakes = { rooms: new Map(), sequenceSlotRooms: new Set(), finalized: false };
    schedulerWakes.set(trx, wakes);
    beforeAuthorityCommit(trx, SCHEDULER_WAKE_FINALIZER, async () => {
      await drainRoomAuthorityWakes(trx);
      wakes.finalized = true;
    });
    afterAuthorityCommit(trx, () => { for (const slotRoomId of wakes.sequenceSlotRooms) serveParkedSequenceReservations(slotRoomId); });
  }
  if (wakes.finalized) throw new Error('Room authority scheduler wake registered after its finalizer ran');
  const causes = wakes.rooms.get(roomId) ?? new Set();
  causes.add(cause);
  wakes.rooms.set(roomId, causes);
  if (cause === 'terminal' || cause === 'reservation') wakes.sequenceSlotRooms.add(roomId);
}
async function drainRoomAuthorityWakes(trx) {
  const wakes = schedulerWakes.get(trx);
  if (!wakes) return;
  let now = null;
  while (wakes.rooms.size > 0) {
    const roomId = [...wakes.rooms.keys()].sort()[0];
    const causes = wakes.rooms.get(roomId);
    wakes.rooms.delete(roomId);
    const queued = await selectTurns(trx).where('room_id', '=', roomId).where('state', '=', 'queued').executeTakeFirst();
    if (!queued) continue;
    now ??= await clock(trx);
    if (causes.has('terminal')) terminalDrainRooms.set(trx, new Set([...(terminalDrainRooms.get(trx) ?? []), roomId]));
    const granted = await grantNext(trx, roomId, now);
    for (const cause of [...causes].sort()) {
      logAuthorityDecisionAfterCommit(trx, { event: 'scheduler_wake', roomId, cause, grantedTransitionIds: granted.map(row => row.transition_id), dbNow: dbTime(now) });
    }
  }
}
async function baselineFor(trx, row, scope, group) {
  let membershipAuthority = null;
  if (group) {
    const { buildPreparedRoomMlsRosterContext } = await import('./e2eeDelivery/mlsLifecycleKernel.js');
    const { normalizePreparedRoomConversationContext } = await import('./e2eeDelivery/contracts.js');
    membershipAuthority = normalizePreparedRoomConversationContext(await buildPreparedRoomMlsRosterContext(trx, {
      serverProfileId: row.server_profile_id, roomId: row.room_id, mlsGroupId: Buffer.from(group.mls_group_id).toString('base64url')
    }), { serverProfileId: row.server_profile_id, roomId: row.room_id, mlsGroupId: Buffer.from(group.mls_group_id).toString('base64url') });
  }
  const baseline = { roomMlsGroupId: group ? Buffer.from(group.mls_group_id).toString('base64url') : null, roomMlsEpoch: group ? Number(group.epoch) : null, serverAuthorityRevision: scope.authority_revision, membershipAuthority, roomSequence: Number(group?.latest_sequence || 0), externalJoinPublication: null };
  if (group?.external_join_group_info) baseline.externalJoinPublication = { publicationId: group.external_join_id, epoch: Number(group.external_join_epoch), groupInfo: Buffer.from(group.external_join_group_info).toString('base64url'), ratchetTree: group.external_join_ratchet_tree ? Buffer.from(group.external_join_ratchet_tree).toString('base64url') : null };
  return assertAuthorityBaseline(baseline);
}
async function recordBlockedReason(trx, row, blockedReason) {
  if (row.blocked_reason === blockedReason) return;
  await trx.updateTable('e2ee_room_authority_transitions').set({ blocked_reason: blockedReason })
    .where('transition_id', '=', row.transition_id).where('state', '=', 'queued').execute();
}
async function recordGrantBlocked(trx, row, blockedReason, now, extra = {}) {
  logAuthorityDecisionAfterCommit(trx, { event: 'turn_grant_blocked', blockedReason, ...extra, dbNow: dbTime(now), ...turnFields(row) });
  await recordBlockedReason(trx, row, blockedReason);
}
async function recordQueueHeadHeld(trx, roomId) {
  const queueHead = await selectTurns(trx).where('room_id', '=', roomId).where('state', '=', 'queued').orderBy('e2ee_room_authority_transitions.ticket').executeTakeFirst();
  if (queueHead) await recordBlockedReason(trx, queueHead, 'held_turn');
}
function grantRefusalCode(trx, row, error) {
  if (typeof error?.code !== 'string' || !/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u.test(error.code) || error.code.startsWith('SQLITE_') || error.code.startsWith('ERR_')) throw error;
  const level = error.code === ROOM_MLS_MEMBERSHIP_REQUIRED_CODE || isExpectedSocketHandlerError(error) ? 'debug' : 'error';
  afterAuthorityCommit(trx, () => { if (logger[level].enabled) logger[level]('Room authority turn refused at grant', { ...turnFields(row), code: error.code, error: error.message }); });
  return error.code;
}
async function grantNext(trx, roomId, now) {
  const heldTurn = await selectTurns(trx).where('room_id', '=', roomId).where('state', 'in', heldStates).executeTakeFirst();
  if (heldTurn) {
    await recordQueueHeadHeld(trx, roomId);
    logAuthorityDecisionAfterCommit(trx, { event: 'turn_grant_blocked', blockedReason: 'held_turn', roomId, blockingTransitionId: heldTurn.transition_id, blockingTicket: heldTurn.ticket, blockingState: heldTurn.state, blockingIntentKind: heldTurn.intent_kind, dbNow: dbTime(now) });
    return [];
  }
  if (terminalDrainRooms.get(trx)?.has(roomId) && parkedSequenceReservationCount(roomId) > 0) {
    const row = rowValue(await selectTurns(trx).where('room_id', '=', roomId).where('state', '=', 'queued').orderBy('e2ee_room_authority_transitions.ticket').executeTakeFirst());
    await recordGrantBlocked(trx, row, 'sequence_reservation_open', now, { parkedReservations: String(parkedSequenceReservationCount(roomId)) });
    parkedFirstRooms.add(roomId);
    return [];
  }
  const queued = await selectTurns(trx).where('room_id', '=', roomId).where('state', '=', 'queued').orderBy('e2ee_room_authority_transitions.ticket').execute();
  for (const raw of queued) {
    let row = rowValue(raw);
    const scope = await ensureRoomAuthorityScopeInTransaction(trx, { roomId, serverProfileId: row.server_profile_id });
    const socket = peerConnections.get(row.initiator_connection_id)?.socket;
    if (!socket || socket.e2eeUserId !== row.initiator_user_id || socket.e2eeDeviceId !== row.initiator_device_id || !isSocketOpen(socket)) { await terminalize(trx, row, 'cancelled', 'connection_closed', 'grant', now); continue; }
    const intentData = { serverProfileId: row.server_profile_id, requesterDeviceId: row.initiator_device_id, operationId: row.operation_id, roomId, intentKind: row.intent_kind, target: row.target };
    try {
      const { authorizeRoomAuthorityIntentInTransaction } = await import('./e2eeDelivery/mlsLifecycleKernel.js');
      await authorizeRoomAuthorityIntentInTransaction(trx, { userId: row.initiator_user_id, socket, data: intentData });
    } catch (error) {
      await terminalize(trx, row, 'rejected', grantRefusalCode(trx, row, error), 'grant', now);
      continue;
    }
    const group = await trx.selectFrom('e2ee_conversation_groups').selectAll().where('room_id', '=', roomId).executeTakeFirst();
    let kind = row.intent_kind;
    const { hasPendingSelfRemoveRowsInTransaction, isPendingRoomLeafRemovalTargetInTransaction, roomHasAccessRevokedLeafInTransaction, roomHasPendingLeafRemovalInTransaction } = await import('./e2eeDelivery/mlsLifecycleKernel.js');
    if (kind === 'room_device_remove' && !await isPendingRoomLeafRemovalTargetInTransaction(trx, { roomId, targetDeviceId: row.target.targetDeviceId, committerUserId: row.initiator_user_id })) kind = 'room_device_remove_satisfied';
    if (kind === 'room_drain_remove' && !await hasPendingSelfRemoveRowsInTransaction(trx, { roomId, pendingSelfRemoveIds: row.target.pendingSelfRemoveIds })) kind = 'room_drain_remove_satisfied';
    if (kind === 'room_protocol_control' && await roomHasAccessRevokedLeafInTransaction(trx, { roomId })) { await recordGrantBlocked(trx, row, 'leaf_removal_pending', now); continue; }
    if (kind === 'room_self_update' && await roomHasPendingLeafRemovalInTransaction(trx, { roomId })) { await recordGrantBlocked(trx, row, 'leaf_removal_pending', now); continue; }
    const reservation = ['room_device_remove_satisfied', 'room_drain_remove_satisfied'].includes(kind) ? null : await trx.selectFrom('e2ee_application_event_sequence_reservations').select('reservation_id').where('room_id', '=', roomId).where('consumed_at', 'is', null).where('expired_at', 'is', null).where('expires_at', '>', now).executeTakeFirst();
    if (reservation) { await recordGrantBlocked(trx, row, 'sequence_reservation_open', now, { reservationId: reservation.reservation_id }); continue; }
    if (kind === 'room_enrollment') {
      const member = group && await trx.selectFrom('e2ee_room_mls_members').select('device_id').where('room_id', '=', roomId).where('device_id', '=', row.initiator_device_id).where('member_state', '=', 'active').executeTakeFirst();
      kind = !group ? 'room_bootstrap' : member && !row.target.localStateLost ? 'room_enrollment_satisfied' : 'room_external_join';
    }
    const baseline = await baselineFor(trx, row, scope, group);
    row = await cas(trx, row, { state: 'held', blocked_reason: null, expires_at: new Date(now.getTime() + HELD_TURN_LIFETIME_MS), execution_kind: kind, room_incarnation_id: scope.room_incarnation_id, server_authority_revision: scope.authority_revision, baseline: JSON.stringify(baseline), executor_user_id: row.initiator_user_id, executor_device_id: row.initiator_device_id, executor_connection_id: row.initiator_connection_id }, now);
    if (SATISFIED_EXECUTION_KINDS.includes(kind)) {
      const target = { serverProfileId: row.server_profile_id, roomId, mlsGroupId: baseline.roomMlsGroupId, epoch: baseline.roomMlsEpoch };
      const receipt = { serverProfileId: row.server_profile_id, operationId: row.operation_id, transitionId: row.transition_id, roomId, roomIncarnationId: row.room_incarnation_id, executionKind: kind,
        result: { event: null, externalJoinInfo: null, group: null, publication: null, member: null, removedMember: null, remainingRevocationRoomIds: [], selfRemove: null, ownerTransitionHash: null } };
      assertRoomAuthorityPreparedTarget(kind, target); assertRoomAuthorityReceipt(kind, receipt);
      row = await cas(trx, row, { state: 'committed', prepared_target: JSON.stringify(target), accepted_receipt: JSON.stringify(receipt), terminal_at: now }, now);
    } else if (kind === 'room_external_join_publish' || kind === 'room_protocol_control') {
      const { prepareRoomAuthorityBaselineInTransaction } = await import('./e2eeDelivery/mlsLifecycleKernel.js');
      let preparation;
      try {
        preparation = await prepareRoomAuthorityBaselineInTransaction(trx, { userId: row.initiator_user_id, socket, transition: row });
      } catch (error) {
        await terminalize(trx, row, 'rejected', grantRefusalCode(trx, row, error), 'grant', now);
        continue;
      }
      assertRoomAuthorityPreparation(kind, preparation);
      row = await cas(trx, row, { state: 'prepared', preparation: JSON.stringify(preparation) }, now);
    }
    if (heldStates.includes(row.state)) await recordQueueHeadHeld(trx, roomId);
    return [row];
  }
  return [];
}
export async function assertAuthorityTransitionInTransaction(trx, { userId, socket, data, states = heldStates, executorOnly = false, sealedReplay = false }) {
  assertAuthorityWriteTransaction(trx); assertRoomAuthorityRuntime();
  const row = await load(trx, data.operationId);
  if (!row || row.transition_id !== data.transitionId) throw fault('NOT_FOUND', 'Authority transition not found');
  await assertLiveRoom(trx, row.room_id);
  owner(row, userId, socket, data, executorOnly);
  if (row.state === 'expired') throw refuseTurn(row, terminalFault(row, 'EXPIRED', 'Authority transition expired'), null);
  if (row.state === 'cancelled') throw refuseTurn(row, terminalFault(row, 'CANCELLED', 'Authority transition cancelled'), null);
  if (!states.includes(row.state)) throw refuseTurn(row, fault('CONFLICT', 'Authority transition phase does not authorize this action'), null);
  const preparationReplay = row.state === 'prepared' && row.prepare_fingerprint === fingerprint(data);
  if (row.state !== 'committed' && !(sealedReplay && row.state === 'sealed') && !preparationReplay && row.transition_revision !== data.expectedTransitionRevision) throw refuseTurn(row, fault('REVISION_MISMATCH', 'Authority transition revision changed'), null);
  return row;
}
export async function readOwnedAuthorityTransitionScopeInTransaction(trx, { userId, socket, data }) {
  assertAuthorityWriteTransaction(trx); assertRoomAuthorityRuntime();
  if (data.serverProfileId !== await getServerProfileIdInTransaction(trx)) throw fault('OWNER_MISMATCH', 'Authority profile mismatch');
  const row = await trx.selectFrom('e2ee_room_authority_transitions')
    .select(['server_profile_id', 'transition_id', 'room_id', 'intent_kind', 'target',
      'initiator_user_id', 'initiator_device_id', 'initiator_connection_id',
      'executor_user_id', 'executor_device_id', 'executor_connection_id'])
    .where('operation_id', '=', data.operationId).executeTakeFirst();
  if (!row || Object.hasOwn(data, 'transitionId') && row.transition_id !== data.transitionId) throw fault('NOT_FOUND', 'Authority transition not found');
  owner(row, userId, socket, data);
  return { roomId: row.room_id, intentKind: row.intent_kind, target: decode(row.target) };
}
export async function enqueueAuthorityTransition({ userId, socket, data }) {
  assertAuthorityTransitionRequest('e2eeAcquireAuthorityTransition', data); assertRoomAuthorityRuntime(); connection(userId, socket, data.requesterDeviceId);
  return await runAuthorityWriteTransaction(async trx => {
    await assertLiveRoom(trx, data.roomId);
    const { authorizeRoomAuthorityIntentInTransaction } = await import('./e2eeDelivery/mlsLifecycleKernel.js');
    await authorizeRoomAuthorityIntentInTransaction(trx, { userId, socket, data });
    const now = await clock(trx);
    let row = await load(trx, data.operationId);
    if (row) { owner(row, userId, socket, data); if (row.request_fingerprint !== fingerprint(data)) throw fault('CONFLICT', 'Operation ID has different canonical intent'); }
    else {
      const collision = await selectTurns(trx).where('room_id', '=', data.roomId).where('initiator_connection_id', '=', socket.id).where('state', 'in', liveStates).execute();
      const colliding = collision.find(existing => existing.intent_kind === data.intentKind
        && (data.intentKind === 'room_enrollment' || canonicalAuthorityJson(decode(existing.target)) === canonicalAuthorityJson(data.target)));
      if (colliding) throw refuseTurn(colliding, fault('CONFLICT', 'An outstanding intent already owns this target'), now);
      const scope = await ensureRoomAuthorityScopeInTransaction(trx, { roomId: data.roomId, serverProfileId: data.serverProfileId });
      const allocated = await trx.updateTable('e2ee_room_authority_scopes').set({ next_ticket: sql`next_ticket + 1` }).where('server_profile_id', '=', data.serverProfileId).where('room_id', '=', data.roomId).where('next_ticket', '<', '9223372036854775807').executeTakeFirst();
      if (Number(allocated.numUpdatedRows) !== 1) throw fault('CONFLICT', 'Authority ticket space exhausted');
      scope.next_ticket = (BigInt(scope.next_ticket) + 1n).toString();
      await trx.insertInto('e2ee_room_authority_transitions').values({ transition_id: crypto.randomUUID(), operation_id: data.operationId, server_profile_id: data.serverProfileId, room_id: data.roomId, room_incarnation_id: scope.room_incarnation_id, server_authority_revision: scope.authority_revision, intent_kind: data.intentKind, execution_kind: null, ticket: scope.next_ticket, transition_revision: '0', state: 'queued', initiator_user_id: userId, initiator_device_id: socket.e2eeDeviceId, initiator_connection_id: socket.id, created_at: now, expires_at: null, target: JSON.stringify(data.target), request_fingerprint: fingerprint(data) }).execute();
      row = await load(trx, data.operationId);
      logAuthorityDecisionAfterCommit(trx, { event: 'turn_created', dbNow: dbTime(now), ...turnFields(row) });
      wakeRoomAuthorityQueueInTransaction(trx, { roomId: data.roomId, cause: 'enqueue' });
      await drainRoomAuthorityWakes(trx);
      row = await load(trx, data.operationId);
    }
    return await project(trx, row, { userId, socket });
  });
}
export async function readAuthorityTransition({ userId, socket, data }) {
  assertAuthorityTransitionRequest('e2eeGetAuthorityTransition', data); assertRoomAuthorityRuntime(); connection(userId, socket, data.requesterDeviceId);
  return await runAuthorityWriteTransaction(async trx => {
    if (data.serverProfileId !== await getServerProfileIdInTransaction(trx)) throw fault('OWNER_MISMATCH', 'Authority profile mismatch');
    const row = await load(trx, data.operationId);
    if (!row) return { serverProfileId: data.serverProfileId, operationId: data.operationId, state: 'not_found' };
    if (row.server_profile_id !== data.serverProfileId) throw fault('OWNER_MISMATCH', 'Authority request profile mismatch');
    const initiator = row.initiator_user_id === userId && row.initiator_device_id === socket.e2eeDeviceId;
    if (row.state !== 'committed' && !initiator) owner(row, userId, socket, data);
    return await project(trx, row, { userId, socket });
  });
}
export async function prepareAuthorityTransition(trx, { userId, socket, data, preparation }) {
  let row = await assertAuthorityTransitionInTransaction(trx, { userId, socket, data, states: ['held', 'prepared'] });
  assertRoomAuthorityPreparation(row.execution_kind, preparation);
  const hash = fingerprint(data);
  if (row.state === 'prepared') {
    if (row.prepare_fingerprint !== hash || canonicalAuthorityJson(row.preparation) !== canonicalAuthorityJson(preparation)) throw fault('CONFLICT', 'Authority preparation is immutable');
    return await project(trx, row, { userId, socket });
  }
  row = await cas(trx, row, { state: 'prepared', preparation: JSON.stringify(preparation), prepare_fingerprint: hash }, null);
  return await project(trx, row, { userId, socket });
}
export async function sealAuthorityTransition({ userId, socket, data }) {
  assertAuthorityTransitionRequest('e2eeSealAuthorityTransition', data); assertRoomAuthorityRuntime();
  let validatingPreparation = false;
  return await runAuthorityWriteTransaction(async trx => {
    let row = await assertAuthorityTransitionInTransaction(trx, { userId, socket, data, states: ['prepared', 'sealed'], executorOnly: true, sealedReplay: true });
    if (row.room_incarnation_id !== data.roomIncarnationId) throw refuseTurn(row, fault('CONFLICT', 'Room incarnation changed'), null);
    if (row.state === 'sealed') { if (canonicalAuthorityJson(row.prepared_target) !== canonicalAuthorityJson(data.preparedTarget)) throw fault('CONFLICT', 'Sealed target cannot change'); return await project(trx, row, { userId, socket }); }
    assertRoomAuthorityPreparedTarget(row.execution_kind, data.preparedTarget);
    validatingPreparation = true;
    const { validateRoomAuthoritySealedTargetInTransaction } = await import('./e2eeDelivery/mlsLifecycleKernel.js');
    await validateRoomAuthoritySealedTargetInTransaction(trx, { userId, socket, data, transition: row });
    row = await cas(trx, row, { state: 'sealed', prepared_target: JSON.stringify(data.preparedTarget) }, null);
    return await project(trx, row, { userId, socket });
  }).catch(async error => {
    if (validatingPreparation && !String(error?.code || '').startsWith('E2EE_AUTHORITY_TRANSITION_')) {
      try {
        await runAuthorityWriteTransaction(trx => terminateAuthorityTransitionInTransaction(trx, { userId, socket, data,
          state: 'rejected', reason: error?.code || 'seal_rejected', stage: 'seal' }));
      } catch (outcomeError) {
        throw Object.assign(new AggregateError([error, outcomeError], 'Authority seal outcome is unresolved', { cause: error }), { code: 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED' });
      }
    }
    throw error;
  });
}
export async function commitAuthorityTransitionInTransaction(trx, { userId, socket, data, receipt }) {
  let row = await assertAuthorityTransitionInTransaction(trx, { userId, socket, data, states: ['sealed', 'committed'], executorOnly: true });
  assertRoomAuthorityReceipt(row.execution_kind, receipt);
  const hash = fingerprint(data);
  if (row.state === 'committed') { if (row.commit_fingerprint !== hash || canonicalAuthorityJson(row.accepted_receipt) !== canonicalAuthorityJson(receipt)) throw fault('CONFLICT', 'Committed operation bytes differ'); return await project(trx, row, { userId, socket }); }
  const eventId = receipt.result?.event?.eventId;
  const recipients = eventId ? await trx.selectFrom('e2ee_device_mailbox').select(['device_id', 'membership_generation']).where('event_id', '=', eventId).execute() : [];
  const committedAt = await clock(trx);
  row = await cas(trx, row, { state: 'committed', accepted_receipt: JSON.stringify(receipt),
    accepted_recipients: JSON.stringify(recipients.map(recipient => ({ deviceId: recipient.device_id, membershipGeneration: recipient.membership_generation === null ? null : Number(recipient.membership_generation) }))),
    commit_fingerprint: hash, terminal_at: committedAt }, committedAt);
  return await project(trx, row, { userId, socket });
}
export async function terminateAuthorityTransitionInTransaction(trx, { userId, socket, data, state = 'rejected', reason, stage }) {
  assertAuthorityWriteTransaction(trx);
  let row = await load(trx, data.operationId);
  if (!row || row.transition_id !== data.transitionId) throw fault('NOT_FOUND', 'Authority transition not found');
  owner(row, userId, socket, data);
  if (!terminalStates.includes(row.state)) {
    const now = await clock(trx);
    if (row.transition_revision !== data.expectedTransitionRevision) throw refuseTurn(row, fault('REVISION_MISMATCH', 'Authority terminal revision changed'), now);
    if (!['rejected', 'cancelled', 'expired'].includes(state)) throw new Error('Invalid negative authority outcome');
    row = await terminalize(trx, row, state, reason, stage, now);
    await rearmLeafRemovals(trx, [row]);
  }
  return await project(trx, row, { userId, socket });
}
export async function cancelAuthorityTransition({ userId, socket, data }) {
  assertAuthorityTransitionRequest('e2eeCancelAuthorityTransition', data); assertRoomAuthorityRuntime();
  return await runAuthorityWriteTransaction(trx => terminateAuthorityTransitionInTransaction(trx, { userId, socket, data, state: 'cancelled', reason: 'owner_cancelled', stage: data.stage }));
}
export async function captureRoomSecurityMutationInTransaction(trx, { roomIds, transitionId = null }) {
  assertAuthorityWriteTransaction(trx);
  for (const roomId of [...new Set(roomIds)].sort()) {
    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [roomId] });
    await cancelHeldRoomTurnsInTransaction(trx, { roomIds: [roomId], transitionId, reason: 'security_cutoff' });
  }
}
export async function cancelHeldRoomTurnsInTransaction(trx, { roomIds, transitionId = null, reason }) {
  assertAuthorityWriteTransaction(trx);
  if (!ROOM_CAPTURE_CANCEL_REASONS.includes(reason)) throw new Error('Invalid room capture cancel reason');
  const now = await clock(trx);
  for (const roomId of [...new Set(roomIds)].sort()) {
    await assertLiveRoom(trx, roomId);
    const rows = (await selectTurns(trx).where('room_id', '=', roomId).where('state', 'in', heldStates).execute()).filter(raw => raw.transition_id !== transitionId);
    for (const raw of rows) await terminalize(trx, rowValue(raw), 'cancelled', reason, 'authority_mutation', now);
    await rearmLeafRemovals(trx, rows);
  }
}
export async function advanceRoomAuthorityRevisionInTransaction(trx, { roomIds }) {
  assertAuthorityWriteTransaction(trx);
  let advanced = advancedRooms.get(trx); if (!advanced) { advanced = new Set(); advancedRooms.set(trx, advanced); }
  for (const roomId of [...new Set(roomIds)].sort()) {
    if (advanced.has(roomId)) continue;
    const scope = await ensureRoomAuthorityScopeInTransaction(trx, { roomId });
    await recordRoomAuthorityHeadInTransaction(trx, { roomId });
    let previous = previousAuthorityScopes.get(trx); if (!previous) { previous = new Map(); previousAuthorityScopes.set(trx, previous); }
    previous.set(roomId, { roomIncarnationId: scope.room_incarnation_id, serverAuthorityRevision: scope.authority_revision });
    const result = await trx.updateTable('e2ee_room_authority_scopes').set({ authority_revision: sql`authority_revision + 1` }).where('server_profile_id', '=', scope.server_profile_id).where('room_id', '=', roomId).where('authority_revision', '<', '9223372036854775807').executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) throw fault('CONFLICT', 'Authority revision space exhausted');
    logAuthorityDecisionAfterCommit(trx, { event: 'revision_advance', roomId, roomIncarnationId: scope.room_incarnation_id, previousServerAuthorityRevision: scope.authority_revision, serverAuthorityRevision: (BigInt(scope.authority_revision) + 1n).toString() });
    wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause: 'revision' });
    advanced.add(roomId);
  }
}
export async function assertRoomTurnExclusiveInTransaction(trx, { roomId, transitionId }) {
  assertAuthorityWriteTransaction(trx);
  if (typeof transitionId !== 'string' || transitionId.length === 0) throw new TypeError('Room turn exclusivity is asserted only by a turn\'s own work');
  await assertLiveRoom(trx, roomId);
  const held = await selectTurns(trx).where('room_id', '=', roomId).where('state', 'in', heldStates).executeTakeFirst();
  if (held && held.transition_id !== transitionId) throw refuseTurn(held, fault('CONFLICT', 'Room is held by another transition'), null);
}
export async function assertRoomSequenceSlotFreeInTransaction(trx, { roomId, senderDeviceId }) {
  assertAuthorityWriteTransaction(trx);
  await assertLiveRoom(trx, roomId);
  const held = await selectTurns(trx).where('room_id', '=', roomId).where('state', 'in', heldStates).executeTakeFirst();
  const now = await clock(trx);
  const reservation = held ? null : await openSequenceReservations(trx).where('room_id', '=', roomId)
    .where('sender_device_id', '!=', senderDeviceId).where('expires_at', '>', now).executeTakeFirst();
  if (!held && !reservation) return;
  const blocker = held
    ? { blockedReason: 'held_turn', blockingTransitionId: held.transition_id, blockingState: held.state }
    : { blockedReason: 'sequence_reservation_open', blockingReservationId: reservation.reservation_id };
  logAuthorityDecisionNow('emitted', { event: 'reservation_parked', roomId, senderDeviceId, ...blocker, dbNow: dbTime(now) });
  throw Object.assign(new Error('Room sequence slot is held'), { [SEQUENCE_SLOT_BLOCKER]: blocker });
}
function sequenceReservationConnectionOpen(socket) {
  return Boolean(socket?.id) && peerConnections.get(socket.id)?.socket === socket && isSocketOpen(socket);
}
export function admitRoomSequenceReservation({ roomId, socket, attempt }) {
  return new Promise((resolve, reject) => {
    let queue = parkedSequenceReservations.get(roomId);
    if (!queue) { queue = { entries: [], serving: false, woken: false }; parkedSequenceReservations.set(roomId, queue); }
    const entry = { socket, attempt, resolve, reject, inFlight: false, successor: null };
    const earlier = queue.entries.find(queued => queued.socket === socket);
    if (earlier?.inFlight) {
      earlier.successor?.resolve(ROOM_SEQUENCE_RESERVATION_ABANDONED);
      earlier.successor = entry;
      serveParkedSequenceReservations(roomId);
      return;
    }
    if (earlier) {
      queue.entries[queue.entries.indexOf(earlier)] = entry;
      earlier.resolve(ROOM_SEQUENCE_RESERVATION_ABANDONED);
    } else {
      queue.entries.push(entry);
      if (queue.entries.length > 1) return;
    }
    serveParkedSequenceReservations(roomId);
  });
}
export function parkedSequenceReservationCount(roomId) {
  return parkedSequenceReservations.get(roomId)?.entries.length ?? 0;
}
function deferReservationWake(roomId, error) {
  const failure = { roomId, code: error.code ?? null, error: error.message };
  deferredReservationWakes.set(roomId, failure);
  if (isTemporaryAuthorityWriteFailure(error)) logger.warn('Room sequence reservation wake deferred by a temporary database failure', failure);
  else logger.error('Room sequence reservation wake failed; the authority expiry owner re-drives it', failure);
  if (expiryOwner) scheduleAuthorityExpiry(expiryOwner, AUTHORITY_EXPIRY_RETRY_DELAYS_MS[0]);
}
function wakeDeferredReservationRoomsInTransaction(trx) {
  const deferred = [...deferredReservationWakes];
  if (deferred.length === 0) return;
  for (const [roomId] of deferred) {
    if (!parkedFirstRooms.has(roomId)) wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause: 'reservation' });
  }
  afterAuthorityCommit(trx, () => {
    for (const [roomId, failure] of deferred) if (deferredReservationWakes.get(roomId) === failure) deferredReservationWakes.delete(roomId);
  });
}
function serveParkedSequenceReservations(roomId) {
  const queue = parkedSequenceReservations.get(roomId);
  if (!queue) return;
  if (queue.serving) { queue.woken = true; return; }
  queue.serving = true;
  void serveSequenceReservationQueue(roomId, queue).catch(error => deferReservationWake(roomId, error));
}
async function serveSequenceReservationQueue(roomId, queue) {
  const finishHead = (entry, disposition, value, keepPlace = false) => {
    entry[disposition](value);
    queue.entries.shift();
    if (entry.successor) {
      if (keepPlace) queue.entries.unshift(entry.successor);
      else queue.entries.push(entry.successor);
    }
  };
  while (queue.entries.length > 0) {
    queue.woken = false;
    const entry = queue.entries[0];
    if (!sequenceReservationConnectionOpen(entry.socket)) {
      finishHead(entry, 'resolve', ROOM_SEQUENCE_RESERVATION_ABANDONED);
      continue;
    }
    let reservation;
    entry.inFlight = true;
    try {
      reservation = await entry.attempt();
    } catch (error) {
      entry.inFlight = false;
      if (error?.[SEQUENCE_SLOT_BLOCKER]) {
        if (entry.successor) finishHead(entry, 'resolve', ROOM_SEQUENCE_RESERVATION_ABANDONED, true);
        if (!queue.woken) break;
        continue;
      }
      finishHead(entry, 'reject', error);
      continue;
    }
    entry.inFlight = false;
    finishHead(entry, 'resolve', reservation);
  }
  queue.serving = false;
  if (queue.entries.length === 0) parkedSequenceReservations.delete(roomId);
  if (parkedFirstRooms.delete(roomId)) await runAuthorityWriteTransaction(trx => wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause: 'reservation' }));
}
function deviceHasOtherOpenSocket(connectionId, deviceId) {
  for (const [peerId, peer] of peerConnections) if (peerId !== connectionId && peer.socket?.e2eeDeviceId === deviceId && isSocketOpen(peer.socket)) return true;
  return false;
}
async function expireSequenceReservations(trx, reservations, now) {
  if (reservations.length === 0) return;
  await trx.updateTable('e2ee_application_event_sequence_reservations').set({ expired_at: now })
    .where('reservation_id', 'in', reservations.map(reservation => reservation.reservation_id)).where('consumed_at', 'is', null).where('expired_at', 'is', null).execute();
  for (const reservation of reservations) wakeRoomAuthorityQueueInTransaction(trx, { roomId: reservation.room_id, cause: 'reservation' });
}
function openSequenceReservations(trx) {
  return trx.selectFrom('e2ee_application_event_sequence_reservations').select(['reservation_id', 'room_id', 'expires_at']).where('consumed_at', 'is', null).where('expired_at', 'is', null);
}
export async function cancelConnectionAuthorityTransitions({ connectionId, deviceId, reason = 'socket_close' }) {
  assertRoomAuthorityRuntime();
  if (deviceId !== null && typeof deviceId !== 'string') throw new TypeError('cancelConnectionAuthorityTransitions requires a device id or null');
  return await runAuthorityWriteTransaction(async trx => {
    const rows = await selectTurns(trx).where('state', 'in', liveStates).where(eb => eb.or([eb('initiator_connection_id', '=', connectionId), eb('executor_connection_id', '=', connectionId)])).execute();
    const now = await clock(trx); for (const row of rows) await terminalize(trx, rowValue(row), 'cancelled', reason, 'connection_close', now);
    if (deviceId !== null && !deviceHasOtherOpenSocket(connectionId, deviceId)) {
      await expireSequenceReservations(trx, await openSequenceReservations(trx).where('sender_device_id', '=', deviceId).execute(), now);
    }
    return [...new Set(rows.map(row => row.room_id))].sort();
  });
}
async function nextAuthorityExpiryDelay(trx, now) {
  const turn = await trx.selectFrom('e2ee_room_authority_transitions').select('expires_at').where('state', 'in', heldStates).orderBy('expires_at').limit(1).executeTakeFirst();
  const reservation = await openSequenceReservations(trx).orderBy('expires_at').limit(1).executeTakeFirst();
  const due = [turn, reservation].filter(Boolean).map(row => normalizeDate(row.expires_at, 'authority expiry expiresAt').getTime());
  return due.length === 0 ? null : Math.max(0, Math.min(...due) - now.getTime());
}
async function expireDueAuthority() {
  assertRoomAuthorityRuntime();
  return await runAuthorityWriteTransaction(async trx => {
    const now = await clock(trx);
    const turns = await selectTurns(trx).where('state', 'in', heldStates).where('expires_at', '<=', now).execute();
    for (const raw of turns) {
      const row = await terminalize(trx, rowValue(raw), 'expired', 'fixed_deadline', 'expiry', now);
      wakeRoomAuthorityQueueInTransaction(trx, { roomId: row.room_id, cause: 'expiry' });
    }
    await rearmLeafRemovals(trx, turns);
    await expireSequenceReservations(trx, await openSequenceReservations(trx).where('expires_at', '<=', now).execute(), now);
    wakeDeferredReservationRoomsInTransaction(trx);
    return await nextAuthorityExpiryDelay(trx, now);
  });
}
function scheduleAuthorityExpiry(owner, delayMs) {
  if (expiryOwner !== owner || owner.stopped) return;
  const fireAt = Date.now() + delayMs;
  if (owner.timer !== null && owner.fireAt <= fireAt) return;
  clearTimeout(owner.timer);
  owner.fireAt = fireAt;
  owner.timer = setTimeout(() => fireAuthorityExpiry(owner), delayMs);
  owner.timer.unref();
}
function fireAuthorityExpiry(owner) {
  if (expiryOwner !== owner || owner.stopped) return;
  owner.timer = null;
  owner.fireAt = null;
  const pending = expireDueAuthority().then(delayMs => {
    if (owner.temporaryFailures > 0) logger.info('Room authority expiry pass recovered after a temporary database failure', { attempts: owner.temporaryFailures });
    owner.temporaryFailures = 0;
    if (delayMs !== null) scheduleAuthorityExpiry(owner, delayMs);
    owner.passes.delete(pending);
  }, error => {
    if (owner.stopped || !isTemporaryAuthorityWriteFailure(error)) throw error;
    owner.temporaryFailures += 1;
    const retryMs = AUTHORITY_EXPIRY_RETRY_DELAYS_MS[Math.min(owner.temporaryFailures, AUTHORITY_EXPIRY_RETRY_DELAYS_MS.length) - 1];
    const fields = { attempt: owner.temporaryFailures, retryMs, code: error.code ?? null, error: error.message };
    if (owner.temporaryFailures === 1) logger.warn('Room authority expiry pass deferred by a temporary database failure', fields);
    else logger.debug('Room authority expiry pass still deferred by a temporary database failure', fields);
    scheduleAuthorityExpiry(owner, retryMs);
    owner.passes.delete(pending);
  });
  owner.passes.add(pending);
  return pending;
}
export function armAuthorityExpiryAfterCommit(trx, { expiresAt, dbNow }) {
  const delayMs = Math.max(0, normalizeDate(expiresAt, 'authority expiry expiresAt').getTime() - dbNow.getTime());
  afterAuthorityCommit(trx, () => { if (expiryOwner) scheduleAuthorityExpiry(expiryOwner, delayMs); });
}
export async function startAuthorityTransitionExpiry() {
  assertRoomAuthorityRuntime();
  if (expiryOwner) throw new Error('Room authority expiry owner is already running');
  const owner = { timer: null, fireAt: null, stopped: false, passes: new Set(), temporaryFailures: 0 };
  expiryOwner = owner;
  expiryRetirement = null;
  await fireAuthorityExpiry(owner);
}
export function stopAuthorityTransitionExpiry() {
  if (!expiryOwner || expiryOwner.stopped) return expiryRetirement;
  const owner = expiryOwner;
  owner.stopped = true;
  clearTimeout(owner.timer);
  owner.timer = null;
  owner.fireAt = null;
  expiryRetirement = Promise.allSettled([...owner.passes]).then(results => {
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Room authority expiry retirement failed');
    owner.passes.clear();
    expiryOwner = null;
  });
  return expiryRetirement;
}
export async function initializeAuthorityTransitionsForRuntime({ runtimeId: id, assertCurrent }) {
  runtimeId = id; assertRuntime = assertCurrent; assertRoomAuthorityRuntime();
  await runAuthorityWriteTransaction(async trx => { const now = await clock(trx); const rows = await selectTurns(trx).where('state', 'in', liveStates).execute(); for (const row of rows) await terminalize(trx, rowValue(row), 'cancelled', 'runtime_replaced', 'startup', now); });
}
export async function retireRoomAuthorityScopeInTransaction(trx, { roomId }) {
  assertAuthorityWriteTransaction(trx);
  assertRoomAuthorityRuntime();
  let scope = await trx.selectFrom('e2ee_room_authority_scopes').selectAll().where('room_id', '=', roomId).executeTakeFirst();
  if (!scope) scope = await ensureRoomAuthorityScopeInTransaction(trx, { roomId });
  const now = await clock(trx);
  for (const row of await selectTurns(trx).where('room_id', '=', roomId).where('state', 'in', liveStates).execute()) {
    await terminalize(trx, rowValue(row), 'cancelled', 'room_retired', 'room_retirement', now);
  }
  await trx.updateTable('e2ee_room_authority_scopes').set({ retired_at: scope.retired_at ?? now }).where('room_id', '=', roomId).execute();
  if (scope.retired_at == null) logAuthorityDecisionAfterCommit(trx, { event: 'scope_retired', roomId, roomIncarnationId: scope.room_incarnation_id, via: 'room_retirement' });
}

export async function inspectRoomAuthorityRetirementInTransaction(trx, { roomId }) {
  assertAuthorityWriteTransaction(trx);
  const unresolved = [];
  for (const row of await selectTurns(trx).where('room_id', '=', roomId).execute()) if (!terminalStates.includes(row.state)) unresolved.push({ kind: 'authority-transition', id: String(row.transition_id) });
  unresolved.sort((a, b) => a.id.localeCompare(b.id));
  return { roomId, ready: unresolved.length === 0, unresolved };
}

export async function finalizeRetiredRoomAuthorityScopeInTransaction(trx, { roomId }) {
  const inspection = await inspectRoomAuthorityRetirementInTransaction(trx, { roomId });
  if (!inspection.ready) throw Object.assign(new Error('Room authority cleanup is pending'), { code: 'E2EE_ROOM_AUTHORITY_CLEANUP_PENDING', details: inspection });
  const scope = (await trx.selectFrom('e2ee_room_authority_scopes').selectAll().where('room_id', '=', roomId).executeTakeFirst()) ?? await ensureRoomAuthorityScopeInTransaction(trx, { roomId });
  await trx.updateTable('e2ee_room_authority_scopes').set({ retired_at: scope.retired_at ?? await clock(trx) }).where('room_id', '=', roomId).execute();
  if (scope.retired_at == null) logAuthorityDecisionAfterCommit(trx, { event: 'scope_retired', roomId, roomIncarnationId: scope.room_incarnation_id, via: 'finalize' });
  return inspection;
}

export async function resetRoomAuthorityIncarnationInTransaction(trx, { roomId }) {
  assertAuthorityWriteTransaction(trx);
  const inspection = await inspectRoomAuthorityRetirementInTransaction(trx, { roomId });
  if (!inspection.ready) assertRoomAuthorityRuntime();
  const scope = await ensureRoomAuthorityScopeInTransaction(trx, { roomId });
  await recordRoomAuthorityHeadInTransaction(trx, { roomId });
  const previousScope = previousRoomAuthorityScopeInTransaction(trx, roomId) ?? { roomIncarnationId: scope.room_incarnation_id, serverAuthorityRevision: scope.authority_revision };
  const authorityScope = { roomIncarnationId: crypto.randomUUID(), serverAuthorityRevision: (BigInt(scope.authority_revision) + 1n).toString() };
  const result = await trx.updateTable('e2ee_room_authority_scopes').set({ room_incarnation_id: authorityScope.roomIncarnationId, authority_revision: authorityScope.serverAuthorityRevision })
    .where('server_profile_id', '=', scope.server_profile_id).where('room_id', '=', roomId).where('room_incarnation_id', '=', scope.room_incarnation_id)
    .where('authority_revision', '<', '9223372036854775807').executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) throw fault('CONFLICT', 'Room incarnation compare-and-swap failed');
  let advanced = advancedRooms.get(trx); if (!advanced) { advanced = new Set(); advancedRooms.set(trx, advanced); }
  advanced.add(roomId);
  wakeRoomAuthorityQueueInTransaction(trx, { roomId, cause: 'revision' });
  await cancelHeldRoomTurnsInTransaction(trx, { roomIds: [roomId], reason: 'security_cutoff' });
  logAuthorityDecisionAfterCommit(trx, { event: 'incarnation_reset', roomId, previousRoomIncarnationId: previousScope.roomIncarnationId, previousServerAuthorityRevision: String(previousScope.serverAuthorityRevision), roomIncarnationId: authorityScope.roomIncarnationId, serverAuthorityRevision: authorityScope.serverAuthorityRevision });
  return { serverProfileId: scope.server_profile_id, roomId, previousScope, authorityScope };
}

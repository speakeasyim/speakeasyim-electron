import crypto from 'crypto';
import { db, sql, isPostgres } from '../kyselyDb.js';
import { parseSequenceId } from '../../../shared/idFamilyContract.mjs';
import { lockRecoveryOpaqueAdmission } from './opaqueOperations.js';
import { canonicalJsonBytes, requireEligibleE2eeDevice, verifyEd25519Signature } from '../e2eeDeviceCredentialDb.js';
import { evaluateRoomAccess, evaluateRetainedRoomHistoryAccess } from '../conversationAccessService.js';
import {
  assertRecoveryPersistenceReady, normalizeBaseContract, assertExactObject, requireArray, requireString,
  requireUuid, requireSafeInteger, lockForUpdate, decodeBase64Url, encodeBase64Url, decodeSha256,
  E2EE_RECOVERY_PROTOCOL, RECOVERY_ED25519_SIGNATURE_BYTES, RECOVERY_HISTORY_NONCE_BYTES,
  RECOVERY_HISTORY_MAX_BATCH_ROWS, RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES,
  RECOVERY_HISTORY_MAX_BATCH_CIPHERTEXT_BYTES, RECOVERY_HISTORY_MAX_COVERAGE_IDS, RECOVERY_HISTORY_MAX_PAGE_ROWS,
  UPLOAD_RECOVERY_HISTORY_FIELDS, RECOVERY_HISTORY_UPLOAD_RECORD_FIELDS, GET_RECOVERY_HISTORY_COVERAGE_FIELDS,
  GET_RECOVERY_HISTORY_PAGE_FIELDS, RECOVERY_HISTORY_UPLOAD_SIGNATURE_FIELDS, RECOVERY_HISTORY_PAGE_SIGNATURE_FIELDS, RECOVERY_HISTORY_OUTCOMES,
  RECOVERY_HISTORY_ROW_STATUSES, SETTLE_RECOVERY_HISTORY_RESTORE_FIELDS, RECOVERY_HISTORY_SETTLEMENT_SIGNATURE_FIELDS
} from './contracts.js';
import { createCodedError, E2EE_DEVICE_TRUST_STATE } from '../e2eeDeviceCredentialDb.js';

function parseEventId(value, label) {
  return parseSequenceId(value, label);
}

function requireDistinctEventIds(ids, label) {
  if (new Set(ids).size !== ids.length) throw new Error(`${label} contains duplicate event IDs`);
}

function normalizeUploadRecords(value) {
  const records = requireArray(value, 'records');
  requireSafeInteger(records.length, 'records length', { min: 1, max: RECOVERY_HISTORY_MAX_BATCH_ROWS });
  const normalized = records.map((entry, index) => {
    const label = `records[${index}]`;
    assertExactObject(entry, RECOVERY_HISTORY_UPLOAD_RECORD_FIELDS, label);
    const eventId = parseEventId(entry.eventId, `${label}.eventId`);
    const nonce = decodeBase64Url(`${label}.nonce`, entry.nonce, { minBytes: RECOVERY_HISTORY_NONCE_BYTES, maxBytes: RECOVERY_HISTORY_NONCE_BYTES });
    const ciphertext = decodeBase64Url(`${label}.ciphertext`, entry.ciphertext, { minBytes: 1, maxBytes: RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES });
    const ciphertextSha256 = decodeSha256(`${label}.ciphertextSha256`, entry.ciphertextSha256);
    if (!crypto.createHash('sha256').update(ciphertext).digest().equals(ciphertextSha256)) throw new Error('ciphertextSha256 does not match ciphertext');
    return { eventId, nonce, ciphertext, ciphertextSha256 };
  });
  requireDistinctEventIds(normalized.map(row => row.eventId), 'records');
  if (normalized.reduce((sum, row) => sum + row.ciphertext.length, 0) > RECOVERY_HISTORY_MAX_BATCH_CIPHERTEXT_BYTES) throw new Error('recovery history batch exceeds ciphertext limit');
  return normalized;
}

export function recoveryHistoryUploadSignatureBytes({ serverProfileId, userId, recordId, roomId, records }) {
  return canonicalJsonBytes({
    recoveryProtocol: E2EE_RECOVERY_PROTOCOL, serverProfileId, userId, recordId, roomId,
    rows: records.map(({ eventId, ciphertextSha256 }) => ({ eventId, ciphertextSha256: encodeBase64Url(ciphertextSha256) }))
  }, RECOVERY_HISTORY_UPLOAD_SIGNATURE_FIELDS, 'recovery history upload');
}

export function recoveryHistoryPageSignatureBytes({ serverProfileId, userId, recordId, requestingDeviceId, afterEventId, limit }) {
  return canonicalJsonBytes({
    recoveryProtocol: E2EE_RECOVERY_PROTOCOL, serverProfileId, userId, recordId, requestingDeviceId, afterEventId, limit
  }, RECOVERY_HISTORY_PAGE_SIGNATURE_FIELDS, 'recovery history page');
}

export function recoveryHistorySettlementSignatureBytes({ serverProfileId, userId, recordId, requestingDeviceId }) {
  return canonicalJsonBytes({
    recoveryProtocol: E2EE_RECOVERY_PROTOCOL, serverProfileId, userId, recordId, requestingDeviceId, operation: 'settle-recovery-history-restore'
  }, RECOVERY_HISTORY_SETTLEMENT_SIGNATURE_FIELDS, 'recovery history restore settlement');
}

async function selectActiveRecord(trx, { recordId, userId, serverProfileId, forUpdate }) {
  return trx.selectFrom('e2ee_recovery_opaque_records').select(['record_id', 'backup_quota_bytes'])
    .where('record_id', '=', recordId).where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId)
    .where('state', '=', 'active').$if(forUpdate, q => q.$call(lockForUpdate)).executeTakeFirst();
}

async function availableEventIds(trx, { userId, roomId, eventIds, surface, lockRows }) {
  const access = await evaluateRoomAccess({ userId, roomId, action: 'history', surface, queryDb: trx });
  if (!access.allowed) return new Set();
  const rows = await trx.selectFrom('e2ee_group_events').select('event_id').where('event_id', 'in', eventIds)
    .where('room_id', '=', roomId).where('event_kind', '=', 'application').where('recipient_device_id', 'is', null)
    .where('retracted_at', 'is', null).orderBy('event_id', 'asc')
    .$if(lockRows && isPostgres(), q => q.forKeyShare()).execute();
  const suppressed = rows.length ? await trx.selectFrom('chat_message_user_deletions').select('message_id')
    .where('user_id', '=', userId).where('room_id', '=', roomId)
    .where('message_id', 'in', rows.map(row => String(row.event_id))).execute() : [];
  const suppressedIds = new Set(suppressed.map(row => Number(row.message_id)));
  return new Set(rows.map(row => Number(row.event_id)).filter(id => !suppressedIds.has(id)));
}

async function recordCiphertextBytes(trx, recordId) {
  const row = await trx.selectFrom('e2ee_recovery_history_records').select(sql`coalesce(sum(length(ciphertext)), 0)`.as('bytes'))
    .where('record_id', '=', recordId).executeTakeFirstOrThrow();
  return requireSafeInteger(Number(row.bytes), 'stored ciphertext bytes');
}

export async function readRecoveryHistoryCoverage(trx, { recordId, eventIds }) {
  const rows = eventIds.length ? await trx.selectFrom('e2ee_recovery_history_records').select('event_id')
    .where('record_id', '=', recordId).where('event_id', 'in', eventIds).execute() : [];
  const stored = new Set(rows.map(row => Number(row.event_id)));
  const count = await trx.selectFrom('e2ee_recovery_history_records').select(sql`count(*)`.as('count'))
    .where('record_id', '=', recordId).executeTakeFirstOrThrow();
  return { storedEventIds: eventIds.filter(id => stored.has(id)), recordStoredCount: requireSafeInteger(Number(count.count), 'recordStoredCount') };
}

export async function storeRecoveryHistoryRecords(trx, rows) {
  if (rows.length > 0) await trx.insertInto('e2ee_recovery_history_records').values(rows)
    .onConflict(conflict => conflict.columns(['record_id', 'event_id']).doNothing()).execute();
}

export async function uploadRecoveryHistoryRecords({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, UPLOAD_RECOVERY_HISTORY_FIELDS, 'e2eeUploadRecoveryHistoryRecords data');
  userId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const roomId = requireUuid(data.roomId, 'roomId');
  const signedByDeviceId = requireUuid(data.signedByDeviceId, 'signedByDeviceId');
  const records = normalizeUploadRecords(data.records);
  const uploadSignature = decodeBase64Url('uploadSignature', data.uploadSignature, { minBytes: RECOVERY_ED25519_SIGNATURE_BYTES, maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES });
  const upload = await db().transaction().execute(async trx => {
    await lockRecoveryOpaqueAdmission(trx, { userId, serverProfileId: base.serverProfileId });
    const eventIds = records.map(row => row.eventId);
    const available = await availableEventIds(trx, { userId, roomId, eventIds, surface: 'e2ee_recovery_history_upload', lockRows: true });
    const signingDevice = await requireEligibleE2eeDevice(trx, { serverProfileId: base.serverProfileId, userId, deviceId: signedByDeviceId, purpose: 'recovery history upload' });
    verifyEd25519Signature({ publicKeyBytes: Buffer.from(signingDevice.identity_public_key), payloadBytes: recoveryHistoryUploadSignatureBytes({ serverProfileId: base.serverProfileId, userId, recordId, roomId, records }), signatureBytes: uploadSignature, label: 'recovery history upload' });
    const record = await selectActiveRecord(trx, { recordId, userId, serverProfileId: base.serverProfileId, forUpdate: true });
    if (!record) return { outcome: RECOVERY_HISTORY_OUTCOMES.RECORD_INACTIVE, results: [], recordStoredCount: 0 };
    const quota = requireSafeInteger(Number(record.backup_quota_bytes), 'recovery record backup quota', { min: 1 });
    const coverage = await readRecoveryHistoryCoverage(trx, { recordId, eventIds });
    const existing = new Set(coverage.storedEventIds);
    let used = await recordCiphertextBytes(trx, recordId);
    const rows = [];
    const results = records.map(row => {
      let status;
      if (!available.has(row.eventId)) status = RECOVERY_HISTORY_ROW_STATUSES.UNAVAILABLE;
      else if (existing.has(row.eventId)) status = RECOVERY_HISTORY_ROW_STATUSES.EXISTS;
      else if (used + row.ciphertext.length > quota) status = RECOVERY_HISTORY_ROW_STATUSES.QUOTA;
      else {
        status = RECOVERY_HISTORY_ROW_STATUSES.STORED;
        used += row.ciphertext.length;
        rows.push({ record_id: recordId, event_id: row.eventId, user_id: userId, signed_by_device_id: signedByDeviceId, nonce: row.nonce, ciphertext: row.ciphertext, ciphertext_sha256: encodeBase64Url(row.ciphertextSha256) });
      }
      return { eventId: row.eventId, status };
    });
    await storeRecoveryHistoryRecords(trx, rows);
    const { recordStoredCount } = await readRecoveryHistoryCoverage(trx, { recordId, eventIds: [] });
    return { outcome: RECOVERY_HISTORY_OUTCOMES.STORED, results, recordStoredCount };
  });
  return { serverProfileId: base.serverProfileId, outcome: upload.outcome, recordId, roomId, results: upload.results, recordStoredCount: upload.recordStoredCount };
}

export async function getRecoveryHistoryCoverage({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, GET_RECOVERY_HISTORY_COVERAGE_FIELDS, 'e2eeGetRecoveryHistoryCoverage data');
  userId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const roomId = requireUuid(data.roomId, 'roomId');
  const rawEventIds = requireArray(data.eventIds, 'eventIds');
  requireSafeInteger(rawEventIds.length, 'eventIds length', { min: 1, max: RECOVERY_HISTORY_MAX_COVERAGE_IDS });
  const eventIds = rawEventIds.map((id, i) => parseEventId(id, `eventIds[${i}]`));
  requireDistinctEventIds(eventIds, 'eventIds');
  const coverage = await db().transaction().execute(async trx => {
    const record = await selectActiveRecord(trx, { recordId, userId, serverProfileId: base.serverProfileId, forUpdate: false });
    if (!record) return { outcome: RECOVERY_HISTORY_OUTCOMES.RECORD_INACTIVE, storedEventIds: [], unavailableEventIds: [], recordStoredCount: 0 };
    const stored = await readRecoveryHistoryCoverage(trx, { recordId, eventIds });
    const available = await availableEventIds(trx, { userId, roomId, eventIds, surface: 'e2ee_recovery_history_coverage', lockRows: false });
    const storedIds = new Set(stored.storedEventIds);
    return { outcome: RECOVERY_HISTORY_OUTCOMES.OK, ...stored, unavailableEventIds: eventIds.filter(id => !storedIds.has(id) && !available.has(id)) };
  });
  return { serverProfileId: base.serverProfileId, outcome: coverage.outcome, recordId, roomId, storedEventIds: coverage.storedEventIds, unavailableEventIds: coverage.unavailableEventIds, recordStoredCount: coverage.recordStoredCount };
}

export async function getRecoveryHistoryPage({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, GET_RECOVERY_HISTORY_PAGE_FIELDS, 'e2eeGetRecoveryHistoryPage data');
  userId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const requestingDeviceId = requireUuid(data.requestingDeviceId, 'requestingDeviceId');
  const afterEventId = data.afterEventId === null ? null : parseEventId(data.afterEventId, 'afterEventId');
  const limit = requireSafeInteger(data.limit, 'limit', { min: 1, max: RECOVERY_HISTORY_MAX_PAGE_ROWS });
  const pageSignature = decodeBase64Url('pageSignature', data.pageSignature, { minBytes: RECOVERY_ED25519_SIGNATURE_BYTES, maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES });
  const page = await db().transaction().execute(async trx => {
    const requestingDevice = await requireEligibleE2eeDevice(trx, { serverProfileId: base.serverProfileId, userId, deviceId: requestingDeviceId, purpose: 'recovery history read', forUpdate: false });
    verifyEd25519Signature({ publicKeyBytes: Buffer.from(requestingDevice.identity_public_key), payloadBytes: recoveryHistoryPageSignatureBytes({ serverProfileId: base.serverProfileId, userId, recordId, requestingDeviceId, afterEventId, limit }), signatureBytes: pageSignature, label: 'recovery history read' });
    const record = await selectActiveRecord(trx, { recordId, userId, serverProfileId: base.serverProfileId, forUpdate: false });
    if (!record) return { outcome: RECOVERY_HISTORY_OUTCOMES.RECORD_INACTIVE, records: [], skippedRooms: [], nextAfterEventId: null };
    const scanned = await trx.selectFrom('e2ee_recovery_history_records as history')
      .innerJoin('e2ee_group_events as event', 'event.event_id', 'history.event_id')
      .select(['history.event_id', 'event.room_id', 'event.created_at', sql`length(${sql.ref('history.ciphertext')})`.as('ciphertext_bytes')])
      .where('history.record_id', '=', recordId).$if(afterEventId !== null, q => q.where('history.event_id', '>', afterEventId))
      .orderBy('history.event_id', 'asc').limit(limit).execute();
    const included = [];
    let bytes = 0;
    let lastProcessed = afterEventId;
    const skippedRooms = [];
    let cut = false;
    for (const row of scanned) {
      const roomId = String(row.room_id);
      const access = await evaluateRetainedRoomHistoryAccess({ userId, roomId, eventCreatedAt: row.created_at, queryDb: trx });
      if (!access.allowed) {
        let skipped = skippedRooms.find(entry => entry.roomId === roomId && entry.reason === access.reason);
        if (!skipped) {
          const room = await trx.selectFrom('rooms').select('name').where('id', '=', roomId).executeTakeFirst();
          skipped = { roomId, roomName: room ? String(room.name) : null, reason: access.reason, count: 0 };
          skippedRooms.push(skipped);
        }
        skipped.count += 1;
        lastProcessed = Number(row.event_id);
        continue;
      }
      const ciphertextBytes = requireSafeInteger(Number(row.ciphertext_bytes), 'ciphertext bytes');
      if (included.length && bytes + ciphertextBytes > RECOVERY_HISTORY_MAX_BATCH_CIPHERTEXT_BYTES) {
        cut = true;
        break;
      }
      bytes += ciphertextBytes;
      included.push({ eventId: Number(row.event_id), roomId });
      lastProcessed = Number(row.event_id);
    }
    const payloads = included.length ? await trx.selectFrom('e2ee_recovery_history_records')
      .select(['event_id', 'nonce', 'ciphertext', 'ciphertext_sha256'])
      .where('record_id', '=', recordId).where('event_id', 'in', included.map(entry => entry.eventId))
      .orderBy('event_id', 'asc').execute() : [];
    const payloadById = new Map(payloads.map(row => [Number(row.event_id), row]));
    const records = included.flatMap(({ eventId, roomId }) => {
      const row = payloadById.get(eventId);
      if (!row) throw new Error('Recovery history payload disappeared during restore');
      return [{ eventId, roomId, nonce: encodeBase64Url(row.nonce), ciphertext: encodeBase64Url(row.ciphertext), ciphertextSha256: String(row.ciphertext_sha256) }];
    });
    return { outcome: skippedRooms.length ? RECOVERY_HISTORY_OUTCOMES.PARTIAL : RECOVERY_HISTORY_OUTCOMES.OK, records, skippedRooms, nextAfterEventId: cut || scanned.length === limit ? lastProcessed : null };
  });
  return { serverProfileId: base.serverProfileId, outcome: page.outcome, recordId, records: page.records, skippedRooms: page.skippedRooms, nextAfterEventId: page.nextAfterEventId };
}

export async function listRunningHistoryRestores(trx, { userId, serverProfileId }) {
  const rows = await trx.selectFrom('e2ee_recovery_recovered_devices as recovered')
    .innerJoin('e2ee_devices as device', 'device.device_id', 'recovered.replacement_device_id')
    .select(['recovered.replacement_device_id', 'recovered.record_id', 'device.device_label'])
    .where('recovered.user_id', '=', userId).where('recovered.server_profile_id', '=', serverProfileId)
    .where('recovered.history_restore_state', '=', 'owed')
    .where('device.trust_state', 'in', [E2EE_DEVICE_TRUST_STATE.TRUSTED, E2EE_DEVICE_TRUST_STATE.REPLACEMENT_PENDING])
    .orderBy('recovered.created_at', 'asc').orderBy('recovered.replacement_device_id', 'asc').execute();
  return rows.map(row => ({ deviceId: String(row.replacement_device_id), deviceLabel: String(row.device_label), recordId: String(row.record_id) }));
}

export async function settleRecoveryHistoryRestore({ userId, data }) {
  assertRecoveryPersistenceReady();
  const base = await normalizeBaseContract(data, SETTLE_RECOVERY_HISTORY_RESTORE_FIELDS, 'e2eeSettleRecoveryHistoryRestore data');
  userId = requireString(userId, 'userId');
  const recordId = requireUuid(data.recordId, 'recordId');
  const requestingDeviceId = requireUuid(data.requestingDeviceId, 'requestingDeviceId');
  const settlementSignature = decodeBase64Url('settlementSignature', data.settlementSignature, { minBytes: RECOVERY_ED25519_SIGNATURE_BYTES, maxBytes: RECOVERY_ED25519_SIGNATURE_BYTES });
  await db().transaction().execute(async trx => {
    await lockRecoveryOpaqueAdmission(trx, { userId, serverProfileId: base.serverProfileId });
    const requestingDevice = await requireEligibleE2eeDevice(trx, { serverProfileId: base.serverProfileId, userId, deviceId: requestingDeviceId, purpose: 'recovery history restore settlement', forUpdate: false });
    verifyEd25519Signature({ publicKeyBytes: Buffer.from(requestingDevice.identity_public_key), payloadBytes: recoveryHistorySettlementSignatureBytes({ serverProfileId: base.serverProfileId, userId, recordId, requestingDeviceId }), signatureBytes: settlementSignature, label: 'recovery history restore settlement' });
    const restore = await trx.selectFrom('e2ee_recovery_recovered_devices').select(['recovery_id'])
      .where('user_id', '=', userId).where('server_profile_id', '=', base.serverProfileId)
      .where('replacement_device_id', '=', requestingDeviceId).where('record_id', '=', recordId)
      .$call(lockForUpdate).executeTakeFirst();
    if (!restore) throw createCodedError('E2EE_RECOVERY_HISTORY_RESTORE_NOT_FOUND', 'No saved-message restore was recorded for this device.');
    await trx.updateTable('e2ee_recovery_recovered_devices').set({ history_restore_state: 'settled' })
      .where('recovery_id', '=', restore.recovery_id).execute();
  });
  return { serverProfileId: base.serverProfileId, recordId, requestingDeviceId, historyRestoreState: 'settled' };
}

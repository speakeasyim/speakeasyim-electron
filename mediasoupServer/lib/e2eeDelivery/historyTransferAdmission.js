import { HISTORY_TRANSFER_PROTOCOL } from '../../../shared/e2eeDeliveryContract.mjs';
import { createCodedError } from './transactionInfra.js';
import { normalizeDate } from '../serverDateTime.js';

export function requireCurrentHistoryTransferProtocol(data, surface) {
  if (data === null || typeof data !== 'object' || data.historyTransferProtocol !== HISTORY_TRANSFER_PROTOCOL) {
    throw createCodedError(
      'E2EE_HISTORY_TRANSFER_PROTOCOL_UNSUPPORTED',
      `${surface}: this device uses a different history transfer version than the server. Update Speakeasy on this device, then try the transfer again.`
    );
  }
}

function storedSnapshotDigest(row) {
  const header = JSON.parse(Buffer.from(row.approval_header).toString('utf8'));
  return typeof header.snapshotDigest === 'string' ? header.snapshotDigest : null;
}

export function historyTransferApprovalOwner(storedGrants) {
  const ordered = [...storedGrants].sort((left, right) => {
    const createdDelta = normalizeDate(left.created_at, 'historyGrant.createdAt').getTime() - normalizeDate(right.created_at, 'historyGrant.createdAt').getTime();
    return createdDelta !== 0 ? createdDelta : Number(left.grant_chunk_index) - Number(right.grant_chunk_index);
  });
  return ordered.length === 0 ? null : String(ordered[0].sender_device_id);
}

export function decideHistoryGrantSubmission({ storedGrants, senderDeviceId, grantChunkIndex, grantChunkCount, snapshotDigest, requestExpired }) {
  const owner = historyTransferApprovalOwner(storedGrants);
  if (owner === null) {
    if (requestExpired) {
      throw createCodedError('E2EE_HISTORY_TRANSFER_REQUEST_EXPIRED', 'This history request expired before any of your devices approved it. Ask the other device to request the history again.');
    }
    return { action: 'insert' };
  }
  if (owner !== String(senderDeviceId)) {
    throw createCodedError(
      'E2EE_HISTORY_TRANSFER_ALREADY_APPROVED',
      'Another of your devices is already sending this history. Nothing more is needed from this device.'
    );
  }
  const ownerGrants = storedGrants.filter((row) => String(row.sender_device_id) === owner);
  if (ownerGrants.some((row) => storedSnapshotDigest(row) !== snapshotDigest)) {
    throw createCodedError(
      'E2EE_HISTORY_TRANSFER_SNAPSHOT_CONFLICT',
      'The history on this device changed after it started sending. Ask the other device to request the history again.'
    );
  }
  if (ownerGrants.some((row) => Number(row.grant_chunk_count) !== grantChunkCount)) {
    throw createCodedError(
      'E2EE_HISTORY_GRANT_CHUNK_COUNT_MISMATCH',
      'room history transfer grant chunk count must match the chunks already stored for this approval'
    );
  }
  const existing = ownerGrants.find((row) => Number(row.grant_chunk_index) === grantChunkIndex);
  return existing === undefined ? { action: 'insert' } : { action: 'existing', grant: existing };
}

import Logger from '../Logger.js';
import { ROOM_MLS_OBSERVER_SNAPSHOT_FORMAT, observeRoomConversationMlsGroup } from '../e2eeMlsObserver.js';
import { assertSingleMutationRow, createCodedError, lockForUpdate } from './transactionInfra.js';
import { buildPreparedRoomMlsRosterContext, requireExternalJoinInfoFromGroupRow } from './mlsLifecycleKernel.js';
import { decodeBase64Url, encodeBase64Url, fromJsonColumn, normalizeGroupContext, normalizePreparedRoomConversationContext } from './contracts.js';

const logger = new Logger('RoomMlsObserverState');

export function observeRoomMlsPublicationOfAcceptedState({ groupInfo, ratchetTree, groupContext, identityAuthority, acceptedObserverSnapshot }) {
  const observed = observeRoomConversationMlsGroup({ groupInfo, ratchetTree, groupContext, identityAuthority });
  if (observed.observerSnapshot !== acceptedObserverSnapshot) {
    throw createCodedError('E2EE_ROOM_MLS_PUBLICATION_FORK', 'room MLS publication does not describe the accepted group state');
  }
  if (observed.externalPub === null) {
    throw createCodedError('E2EE_ROOM_MLS_PUBLICATION_EXTERNAL_PUB_MISSING', 'room MLS publication does not carry an ExternalPub key');
  }
  return observed;
}

export function observerSnapshotWriteColumns(observerSnapshotBase64Url) {
  return {
    external_snapshot: decodeBase64Url('observerSnapshot', observerSnapshotBase64Url),
    external_snapshot_format: ROOM_MLS_OBSERVER_SNAPSHOT_FORMAT
  };
}

export function readStoredRoomMlsObserverSnapshot({ storedSnapshot, storedFormat, currentEpoch, groupEpoch, externalJoinInfo, groupContext, identityAuthority, mlsGroupIdText }) {
  if (storedFormat === ROOM_MLS_OBSERVER_SNAPSHOT_FORMAT) {
    return { observerSnapshot: encodeBase64Url(storedSnapshot), rebuilt: false };
  }
  if (groupEpoch !== currentEpoch || externalJoinInfo.epoch !== currentEpoch) {
    throw createCodedError('E2EE_ROOM_MLS_OBSERVER_REBUILD_UNAVAILABLE', 'room MLS external join info does not describe the observed epoch');
  }
  const observed = observeRoomConversationMlsGroup({
    groupInfo: externalJoinInfo.groupInfo,
    ratchetTree: externalJoinInfo.ratchetTree,
    groupContext,
    identityAuthority
  });
  if (observed.mlsGroupId !== mlsGroupIdText || Number(observed.epoch) !== currentEpoch) {
    throw createCodedError('E2EE_ROOM_MLS_OBSERVER_REBUILD_UNAVAILABLE', 'room MLS external join info does not describe the observed epoch');
  }
  return { observerSnapshot: observed.observerSnapshot, rebuilt: true };
}

export async function loadRoomMlsObserverStateForCommit(trx, { serverProfileId, roomId, mlsGroupId, mlsGroupIdText }) {
  const row = await trx.selectFrom('e2ee_mls_observer_states').selectAll()
    .where('room_id', '=', roomId).where('mls_group_id', '=', mlsGroupId)
    .$call(lockForUpdate).executeTakeFirst();
  if (!row) throw createCodedError('E2EE_ROOM_MLS_OBSERVER_STATE_MISSING', 'room MLS observer state was not found');
  if (row.external_snapshot_format === ROOM_MLS_OBSERVER_SNAPSHOT_FORMAT) return row;
  const group = await trx.selectFrom('e2ee_conversation_groups').selectAll()
    .where('room_id', '=', roomId).where('mls_group_id', '=', mlsGroupId).executeTakeFirstOrThrow();
  const scope = { serverProfileId, roomId, mlsGroupId: mlsGroupIdText };
  const groupContext = normalizeGroupContext(fromJsonColumn(row.group_context, 'e2ee_mls_observer_states.group_context'), scope, 'observerRebuild.groupContext');
  const preparedContext = normalizePreparedRoomConversationContext(await buildPreparedRoomMlsRosterContext(trx, { ...scope, forUpdate: false }), scope);
  const result = readStoredRoomMlsObserverSnapshot({
    storedSnapshot: row.external_snapshot,
    storedFormat: row.external_snapshot_format,
    currentEpoch: Number(row.current_epoch),
    groupEpoch: Number(group.epoch),
    externalJoinInfo: requireExternalJoinInfoFromGroupRow(group),
    groupContext,
    identityAuthority: preparedContext.identityAuthority,
    mlsGroupIdText
  });
  const updatedAt = new Date();
  const columns = observerSnapshotWriteColumns(result.observerSnapshot);
  const update = await trx.updateTable('e2ee_mls_observer_states')
    .set({ ...columns, updated_at: updatedAt })
    .where('room_id', '=', roomId).where('mls_group_id', '=', mlsGroupId)
    .where('current_epoch', '=', row.current_epoch).where('updated_sequence', '=', row.updated_sequence).executeTakeFirst();
  assertSingleMutationRow(update, 'E2EE_ROOM_MLS_ATTEMPT_STALE', 'room MLS observer state changed during snapshot rebuild');
  logger.debug('room MLS observer snapshot rebuilt', { roomId, storedFormat: row.external_snapshot_format, format: ROOM_MLS_OBSERVER_SNAPSHOT_FORMAT });
  return { ...row, ...columns, updated_at: updatedAt };
}

import { assertAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { resetRoomAuthorityIncarnationInTransaction } from './e2eeRoomAuthorityTransitions.js';
import { normalizeSqliteWriteValue } from './kyselyDb.js';

const PRIVATE_ROOM_RESET_UNSUPPORTED_CODE = 'E2EE_ROOM_MLS_RESET_PRIVATE_ROOM_UNSUPPORTED';

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string`);
  }
  return value;
}

function affectedRows(result) {
  return Number(result?.numDeletedRows ?? 0n);
}

async function deleteRoomScopedRows(trx, tableName, roomId, deleted) {
  const result = await trx
    .deleteFrom(tableName)
    .where('room_id', '=', roomId)
    .executeTakeFirst();
  deleted[tableName] = affectedRows(result);
}

export async function resetRoomConversationMlsRuntime({ trx, roomId, surface }) {
  assertAuthorityWriteTransaction(trx);
  const normalizedRoomId = requireNonEmptyString(roomId, 'roomId');
  const normalizedSurface = requireNonEmptyString(surface, 'surface');

  const room = await trx
    .selectFrom('rooms')
    .select(['id', 'is_private'])
    .where('id', '=', normalizedRoomId)
    .executeTakeFirst();
  if (!room) {
    throw new Error(`${normalizedSurface}: room MLS runtime reset target room does not exist`);
  }
  if (room.is_private === true || room.is_private === 1) {
    const error = new Error(
      `${normalizedSurface}: room MLS runtime reset is not supported for private rooms; membership is MLS-authoritative`
    );
    error.code = PRIVATE_ROOM_RESET_UNSUPPORTED_CODE;
    error.roomId = normalizedRoomId;
    throw error;
  }

  const authorityReset = await resetRoomAuthorityIncarnationInTransaction(trx, { roomId: normalizedRoomId });
  const now = normalizeSqliteWriteValue(new Date());
  for (const table of ['e2ee_conversation_create_attempts', 'e2ee_conversation_external_join_attempts']) {
    await trx.updateTable(table)
      .set({ attempt_status: 'expired', expired_at: now, updated_at: now })
      .where('room_id', '=', normalizedRoomId)
      .where('attempt_status', '=', 'prepared')
      .execute();
  }
  await trx.updateTable('e2ee_conversation_external_join_publications')
    .set({ publication_status: 'expired', expired_at: now, updated_at: now })
    .where('room_id', '=', normalizedRoomId)
    .where('publication_status', '=', 'prepared')
    .execute();
  const deleted = {};
  await deleteRoomScopedRows(trx, 'e2ee_application_event_sequence_reservations', normalizedRoomId, deleted);
  await deleteRoomScopedRows(trx, 'e2ee_conversation_groups', normalizedRoomId, deleted);

  return {
    roomId: normalizedRoomId,
    surface: normalizedSurface,
    authorityReset,
    deleted,
    hadMlsRuntime: Object.values(deleted).some((count) => count > 0)
  };
}

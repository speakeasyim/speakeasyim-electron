import { readConversationCacheEntries } from '../conversationCrypto/conversationCacheEntries.js';
import { requireInteger, requireNullableString, requireString } from './wireValidation.js';

// Persisted proof that verify-local-mls-rs-roster + repair-external-join-info
// completed for an exact (mlsGroupId, epoch, externalJoinId). A warm relaunch
// with a matching marker re-runs only the cheap invariant checks and skips the
// two WASM-heavy calls (GroupInfo export in verify, external-join observation
// in repair). Any group/epoch/join-info change misses the key and forces the
// full pair again.
const ROOM_MLS_VERIFIED_CURRENT_MARKER_RECORD_VERSION = 'speakeasy-room-mls-verified-current-marker-v1';
const ROOM_MLS_VERIFIED_CURRENT_MARKER_RECORD_KEY_PREFIX = 'room-mls-verified-current:v1:';
function verifiedCurrentMarkerRecordKey(roomId) {
    return `${ROOM_MLS_VERIFIED_CURRENT_MARKER_RECORD_KEY_PREFIX}${requireString(roomId, 'roomId')}`;
}

export async function readVerifiedCurrentMarker({ worker, roomId }) {
    const [entry] = await readConversationCacheEntries(worker, [verifiedCurrentMarkerRecordKey(roomId)]);
    const record = entry.status === 'found' ? entry.record : null;
    if (record === null || record.recordVersion !== ROOM_MLS_VERIFIED_CURRENT_MARKER_RECORD_VERSION) {
        // Absent or written by a different marker schema: a cache miss,
        // not an error — the full verify/repair pair runs and rewrites it.
        return null;
    }
    return Object.freeze({
        roomId: requireString(record.roomId, 'verifiedCurrentMarker.roomId'),
        mlsGroupId: requireString(record.mlsGroupId, 'verifiedCurrentMarker.mlsGroupId'),
        epoch: requireInteger(record.epoch, 'verifiedCurrentMarker.epoch'),
        externalJoinId: requireString(record.externalJoinId, 'verifiedCurrentMarker.externalJoinId'),
        verifiedAt: requireString(record.verifiedAt, 'verifiedCurrentMarker.verifiedAt')
    });
}

export function verifiedCurrentMarkerMatchesState(marker, state) {
    return marker !== null &&
        state.group !== null &&
        marker.roomId === state.roomId &&
        marker.mlsGroupId === state.group.mlsGroupId &&
        marker.epoch === state.group.epoch &&
        marker.externalJoinId === (state.externalJoinInfo?.externalJoinId ?? null);
}

export async function writeVerifiedCurrentMarker({ worker, state }) {
    await worker.writeEncryptedConversationCacheRecords({
        records: [{
            recordKey: verifiedCurrentMarkerRecordKey(state.roomId),
            record: {
                recordVersion: ROOM_MLS_VERIFIED_CURRENT_MARKER_RECORD_VERSION,
                roomId: state.roomId,
                mlsGroupId: requireString(state.group.mlsGroupId, 'state.group.mlsGroupId'),
                epoch: requireInteger(state.group.epoch, 'state.group.epoch'),
                externalJoinId: requireString(state.externalJoinInfo?.externalJoinId, 'state.externalJoinInfo.externalJoinId'),
                verifiedAt: new Date().toISOString()
            }
        }]
    });
}

// An external join the server rejected with
// E2EE_MAILBOX_TARGETS_EMPTY is parked for the exact (mlsGroupId, epoch,
// externalJoinId) it was rejected at, so repeated room opens fail fast instead
// of re-committing a doomed join. The park is held in memory for the session
// only: the server derives mailbox eligibility from live device trust and a
// per-user RBAC read, either of which can become viable without moving this
// tuple, so a durable park could never self-heal.
export function parkedEnrollmentRecord(state) {
    return Object.freeze({
        roomId: requireString(state.roomId, 'state.roomId'),
        mlsGroupId: requireString(state.group.mlsGroupId, 'state.group.mlsGroupId'),
        epoch: requireInteger(state.group.epoch, 'state.group.epoch'),
        externalJoinId: requireNullableString(state.externalJoinInfo?.externalJoinId ?? null, 'state.externalJoinInfo.externalJoinId'),
        parkedAt: new Date().toISOString()
    });
}

export function parkedEnrollmentMatchesState(parked, state) {
    return parked !== null &&
        state.group !== null &&
        parked.roomId === state.roomId &&
        parked.mlsGroupId === state.group.mlsGroupId &&
        parked.epoch === state.group.epoch &&
        parked.externalJoinId === (state.externalJoinInfo?.externalJoinId ?? null);
}

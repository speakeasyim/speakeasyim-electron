import { ROOM_CHAT_SETTINGS_NEW_ROOM_VALUES } from './roomChatSettingsPolicy.js';
// roomsDb.js
// Database wrapper for persistent room configurations using Kysely ORM.
// Works with both PostgreSQL and SQLite databases.

import { db, isSqlite, withOperationProtectedTableScope } from './kyselyDb.js';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { assertConversationMlsAuthorityChangeAllowed } from './e2eeRoomMutationGuards.js';
import { resetRoomConversationMlsRuntime } from './e2eeRoomMlsRuntimeReset.js';
import { avatarMetadataFromRow, joinUserAvatarColumns } from './userAvatarService.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction, captureRoomSecurityMutationInTransaction } from './e2eeRoomAuthorityTransitions.js';

const ROOM_TYPES = new Set(['voice', 'text', 'forum']);
const DEFAULT_ROOM_MAX_FILE_SIZE = 5242880;
export const ROOM_NAME_EXISTS_CODE = 'ROOM_NAME_EXISTS';

class RoomNameConflictError extends Error {
    constructor(cause) {
        super('Room name already exists', { cause });
        this.name = 'RoomNameConflictError';
        this.code = ROOM_NAME_EXISTS_CODE;
    }
}

function isRoomNameConflict(error) {
    if (isSqlite()) {
        return error?.code === 'SQLITE_CONSTRAINT_UNIQUE'
            && error?.message === 'UNIQUE constraint failed: rooms.name';
    }
    return error?.code === '23505'
        && error?.constraint === 'rooms_enabled_public_name_unique';
}

function translateRoomNameConflict(error) {
    if (isRoomNameConflict(error)) {
        throw new RoomNameConflictError(error);
    }
    throw error;
}

// Canonical stored name for 1:1 direct conversations. Never user-facing: the client always derives
// the 1:1 title from the other member. It exists only to satisfy the non-empty-name contract
// (serializeRoomRecordForViewer / assertExactClientRoomDTO both reject blank names).
const DIRECT_CONVERSATION_ROOM_NAME = 'Direct message';

// Raised by the private-room creation / owner-transfer services; the socket handler maps `.code` to
// a client error.
class PrivateRoomError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'PrivateRoomError';
        this.code = code;
    }
}

// dm_pair_key = sha256 over the sorted unique user-id pair (hash, not delimiter-joined). One 1:1
// room per pair forever; groups (>=2 invitees) have a NULL key and never dedupe.
function computeDmPairKey(userIdA, userIdB) {
    const pair = Array.from(new Set([String(userIdA), String(userIdB)])).sort();
    return createHash('sha256').update(JSON.stringify(pair)).digest('hex');
}

// ---------------------------------------------------------------------------
// Helper API
// ---------------------------------------------------------------------------

function normalizeSqliteBoolean(value) {
    if (value === null || value === undefined) {
        return value;
    }

    return Boolean(value);
}

function normalizeRoomRecord(record) {
    if (!isSqlite() || !record) {
        return record;
    }

    return {
        ...record,
        is_private: normalizeSqliteBoolean(record.is_private),
        muted: normalizeSqliteBoolean(record.muted),
        history_transfer_enabled: normalizeSqliteBoolean(record.history_transfer_enabled),
        allow_file_upload: normalizeSqliteBoolean(record.allow_file_upload),
        allow_reactions: normalizeSqliteBoolean(record.allow_reactions),
        allow_replies: normalizeSqliteBoolean(record.allow_replies),
        allow_edits: normalizeSqliteBoolean(record.allow_edits)
    };
}

function normalizeRoomRecords(records) {
    if (!Array.isArray(records)) {
        return records;
    }

    return records.map((record) => normalizeRoomRecord(record));
}

function resolveRoomCreatedBy(options) {
    if (Object.prototype.hasOwnProperty.call(options, 'created_by')) {
        throw new TypeError('roomsDb.addRoom options must use canonical createdBy');
    }

    if (!Object.prototype.hasOwnProperty.call(options, 'createdBy')) {
        return null;
    }

    const { createdBy } = options;
    if (createdBy === null) {
        return null;
    }

    if (typeof createdBy !== 'string' || createdBy.trim().length === 0) {
        throw new TypeError('roomsDb.addRoom createdBy must be a non-empty string or null');
    }

    return createdBy;
}

async function getAllRooms() {
    const rooms = await db()
        .selectFrom('rooms')
        .select([
            'rooms.id',
            'rooms.name',
            'rooms.status',
        'rooms.room_type',
        'rooms.encryption_mode',
        'rooms.max_participants',
        'rooms.max_file_size',
            'rooms.is_private',
            'rooms.private_room_kind',
            'rooms.created_at'
        ])
        .where('rooms.status', '=', 'ENABLED')
        .where('rooms.private_room_bootstrap_state', '=', 'finalized')
        .orderBy('rooms.created_at', 'asc')
        .execute();

    return normalizeRoomRecords(rooms);
}

const ROOM_INSERT_RETURNING = ['id', 'name', 'status', 'room_type', 'encryption_mode', 'max_participants', 'max_file_size', 'is_private', 'private_room_kind', 'dm_pair_key'];

function buildRoomInsertValues(name, roomType, options, chatSettings) {
    const now = new Date();
    const values = {
        id: uuidv4(),
        created_at: now,
        updated_at: now,
        ...chatSettings,
        name,
        room_type: roomType,
        status: 'ENABLED',
        max_participants: options.maxParticipants ?? 100,
        max_file_size: options.maxFileSize ?? DEFAULT_ROOM_MAX_FILE_SIZE,
        is_private: options.isPrivate ?? false,
        encryption_mode: resolveRoomEncryptionMode(roomType),
        created_by: resolveRoomCreatedBy(options),
        required_role_id: options.requiredRoleId ?? null,
        dm_pair_key: options.dmPairKey ?? null,
        history_transfer_enabled: options.historyTransferEnabled === true
    };

    return values;
}

async function addRoom(name, roomType, options, writeAudit) {
    if (typeof writeAudit !== 'function') throw new TypeError('addRoom requires writeAudit');
    if (!ROOM_TYPES.has(roomType)) {
        throw new Error('roomsDb.addRoom roomType must be voice, text, or forum');
    }

    const createdBy = resolveRoomCreatedBy(options);
    return runAuthorityWriteTransaction(async (trx) => {
        if (createdBy !== null) await trx
            .selectFrom('user_profiles')
            .select('user_id')
            .where('user_id', '=', createdBy)
            .executeTakeFirstOrThrow();
        try {
            const room = await trx
                .insertInto('rooms')
                .values(buildRoomInsertValues(name, roomType, options, ROOM_CHAT_SETTINGS_NEW_ROOM_VALUES))
                .returning(ROOM_INSERT_RETURNING)
                .executeTakeFirst();
            await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [room.id] });
            await writeAudit(trx, room);
            return room;
        } catch (error) {
            return translateRoomNameConflict(error);
        }
    });
}


async function updateRoom(id, name, authorize, writeAudit) {
    if (typeof authorize !== 'function') throw new TypeError('updateRoom requires authorize');
    if (typeof writeAudit !== 'function') throw new TypeError('updateRoom requires writeAudit');
    try {
        return await runAuthorityWriteTransaction(async (trx) => {
            await authorize(trx);
            const previous = await trx.selectFrom('rooms').select('name').where('id', '=', id).executeTakeFirst();
            if (!previous) return undefined;
            const room = await trx.updateTable('rooms')
                .set({ name, updated_at: new Date() })
                .where('id', '=', id)
                .returning(['id', 'name', 'status', 'room_type', 'encryption_mode', 'max_file_size', 'is_private', 'private_room_kind'])
                .executeTakeFirstOrThrow();
            const renamed = { oldName: previous.name, room };
            await writeAudit(trx, renamed);
            return renamed;
        });
    } catch (error) {
        return translateRoomNameConflict(error);
    }
}

async function deleteRoom(id, writeAudit) {
    if (typeof writeAudit !== 'function') throw new TypeError('deleteRoom requires writeAudit');
    return await runAuthorityWriteTransaction(async (trx) => {
        const room = await trx
            .selectFrom('rooms')
            .select(['id', 'name', 'is_private', 'status'])
            .where('id', '=', id)
            .executeTakeFirst();
        if (!room) return undefined;
        if (room.status === 'DISABLED') return { id: room.id, name: room.name };
        await cancelHeldRoomTurnsInTransaction(trx, { roomIds: [id], reason: 'security_cutoff' });
        if (room.is_private === true || room.is_private === 1) {
            // Private rooms stay guarded: membership is MLS-authoritative and
            // teardown belongs to the member-remove/self-remove flows.
            await assertConversationMlsAuthorityChangeAllowed({
                queryDb: trx,
                scope: 'room',
                roomId: id,
                surface: 'roomsDb.deleteRoom'
            });
            await captureRoomSecurityMutationInTransaction(trx, { roomIds: [id] });
        } else if (room) {
            // public-room deletion is a server-owned destructive reset of
            // the room's MLS runtime; the reset-first ordering also satisfies
            // the rooms status-update guard trigger below.
            await resetRoomConversationMlsRuntime({
                trx,
                roomId: id,
                surface: 'roomsDb.deleteRoom'
            });
        }
        // Soft delete by setting status to DISABLED
        const disabled = await trx
            .updateTable('rooms')
            .set({
                status: 'DISABLED',
                updated_at: new Date()
            })
            .where('id', '=', id)
            .returning(['id', 'name'])
            .executeTakeFirst();
        await writeAudit(trx, disabled);
        return disabled;
    });
}

async function getRoomById(id) {
    const result = await db()
        .selectFrom('rooms')
        .select([
            'id',
            'name',
            'status',
            'room_type',
            'encryption_mode',
            'max_participants',
            'max_file_size',
            'allow_file_upload',
            'is_private',
            'private_room_kind',
            'required_role_id'
        ])
        .where('id', '=', id)
        .executeTakeFirst();
    
    return normalizeRoomRecord(result);
}

async function getRoomsByType(roomType) {
    const rooms = await db()
        .selectFrom('rooms')
        .select(['id', 'name', 'status', 'room_type', 'encryption_mode', 'max_participants', 'max_file_size', 'is_private', 'private_room_kind'])
        .where('room_type', '=', roomType)
        .where('status', '=', 'ENABLED')
        .where('private_room_bootstrap_state', '=', 'finalized')
        .orderBy('created_at', 'asc')
        .execute();
    
    return normalizeRoomRecords(rooms);
}

function resolveRoomEncryptionMode(roomType) {
    if (roomType === 'forum') {
        return 'plaintext_forum';
    }
    if (roomType === 'text') {
        return 'mls_v2';
    }
    if (roomType === 'voice') {
        return 'media_mls_v1';
    }
    throw new Error(`roomsDb room encryption mode requires canonical roomType: ${roomType}`);
}

// Batch (N+1-free) member population for viewer-scoped private-room DTOs. Returns
// Map<roomId, RoomMemberDTO[]> ordered by joined_at then user_id (deterministic). Uses the canonical
// avatar-aliased JOIN; avatarMetadataFromRow returns null when ANY avatar column is missing
// (LEFT JOIN miss), normalized to BOTH avatarUrl=null AND avatarVersion=null so the member DTO never
// carries an inconsistent (null url, non-null version) pair.
async function getPrivateRoomMembersForRoomIds(roomIds, queryDb) {
    const uniqueRoomIds = Array.from(new Set((Array.isArray(roomIds) ? roomIds : [])
        .map((roomId) => (roomId ?? ''))
        .filter(Boolean)));
    const membersByRoomId = new Map(uniqueRoomIds.map((roomId) => [roomId, []]));
    if (uniqueRoomIds.length === 0) {
        return membersByRoomId;
    }

    const rows = await withOperationProtectedTableScope({
        reason: 'roomsDb.getPrivateRoomMembersForRoomIds',
        tables: ['private_room_members'],
        actions: ['select']
    }, () => {
        let query = queryDb
            .selectFrom('private_room_members as prm')
            .innerJoin('user as u', 'prm.user_id', 'u.id')
            .leftJoin('user_profiles as up', 'up.user_id', 'u.id');
        query = joinUserAvatarColumns(query, { userIdColumn: 'u.id' });
        return query
            .select([
                'prm.room_id as roomId',
                'prm.user_id as userId',
                'prm.role as role',
                'prm.membership_generation as membershipGeneration',
                'prm.membership_event_id as membershipEventId',
                'prm.membership_lifecycle_state as membershipLifecycleState'
            ])
            .select((eb) => eb.fn.coalesce('up.display_name', 'u.name', 'u.email', 'u.id').as('displayName'))
            .where('prm.room_id', 'in', uniqueRoomIds)
            .where('prm.membership_lifecycle_state', '=', 'active')
            .orderBy('prm.room_id', 'asc')
            .orderBy('prm.joined_at', 'asc')
            .orderBy('prm.user_id', 'asc')
            .execute();
    });

    for (const row of rows) {
        const metadata = avatarMetadataFromRow(row, row.userId);
        const member = {
            userId: String(row.userId),
            displayName: String(row.displayName),
            avatarUrl: metadata ? metadata.avatarUrl : null,
            avatarVersion: metadata ? metadata.avatarVersion : null,
            role: String(row.role),
            membershipGeneration: Number(row.membershipGeneration),
            membershipEventId: Number(row.membershipEventId),
            membershipLifecycleState: String(row.membershipLifecycleState)
        };
        const list = membersByRoomId.get(String(row.roomId));
        if (list) {
            list.push(member);
        }
    }

    return membersByRoomId;
}

async function getPrivateRoomMembersForRoom(roomId) {
    const normalizedRoomId = (roomId ?? '');
    if (!normalizedRoomId) {
        return [];
    }
    const membersByRoomId = await getPrivateRoomMembersForRoomIds([normalizedRoomId], db());
    return membersByRoomId.get(normalizedRoomId) || [];
}

async function getRoomMemberCounts(roomIds) {
    const uniqueRoomIds = Array.from(new Set((Array.isArray(roomIds) ? roomIds : [])
        .map((roomId) => (roomId ?? ''))
        .filter(Boolean)));
    const counts = new Map(uniqueRoomIds.map((roomId) => [roomId, 0]));
    if (uniqueRoomIds.length === 0) {
        return counts;
    }
    const rows = await withOperationProtectedTableScope({
        reason: 'roomsDb.getRoomMemberCounts',
        tables: ['private_room_members'],
        actions: ['select']
    }, () => db()
        .selectFrom('private_room_members')
        .select(['room_id'])
        .select((eb) => eb.fn.countAll().as('member_count'))
        .where('room_id', 'in', uniqueRoomIds)
        .where('membership_lifecycle_state', '=', 'active')
        .groupBy('room_id')
        .execute());
    for (const row of rows) {
        counts.set(String(row.room_id), Number(row.member_count));
    }
    return counts;
}

async function addPrivateRoomMember(roomId, userId, role = 'member') {
    throw new PrivateRoomError(
        'DIRECT_PRIVATE_MEMBER_INSERT_DISABLED',
        'private room members must be inserted through the membership authority service'
    );
}

async function removePrivateRoomMember(roomId, userId) {
    throw new PrivateRoomError(
        'DIRECT_PRIVATE_MEMBER_DELETE_DISABLED',
        'private room members must be deleted through the membership authority service'
    );
}

export default {
    getAllRooms,
    addRoom,
    updateRoom,
    deleteRoom,
    getRoomById,
    getRoomsByType,
    getRoomMemberCounts,
    getPrivateRoomMembersForRoom,
    getPrivateRoomMembersForRoomIds,
    addPrivateRoomMember,
    removePrivateRoomMember,
    computeDmPairKey,
    DIRECT_CONVERSATION_ROOM_NAME,
    PrivateRoomError
};

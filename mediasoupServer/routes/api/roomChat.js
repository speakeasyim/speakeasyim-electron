import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { ROOM_CHAT_SETTING_LIMITS, CHAT_MESSAGE_MAX_LENGTH } from '../../../shared/chatDtoContract.mjs';
import { FORUM_WRITE_LIMITS } from '../../../shared/forumWriteContract.mjs';
import { httpIdValidation } from './shared/httpValidation.js';
import { assertRoomMaxFileSize } from '../../../shared/roomDtoContract.mjs';
import { getRoomAttachmentMaxPlaintextBytes } from '../../lib/roomAttachmentPolicy.js';
import { nullableId, parseBetterAuthId, parseSequenceId, parseSequenceIdText, parseUuidId } from '../../../shared/idFamilyContract.mjs';
// Room chat configuration and moderation routes: chat settings, RBAC chat
// policy, room-scoped role assignments, room message stubs (encrypted rooms
// require MLS room transport), and message visibility moderation. Registered
// by the parent apiRoutes plugin with no prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import { logEvent } from '../../lib/auditDb.js';
import roomsDb from '../../lib/roomsDb.js';
import rolesDb from '../../lib/rolesDb.js';
import usersDb from '../../lib/usersDb.js';
import chatDb from '../../lib/chatDb.js';
import { db } from '../../lib/kyselyDb.js';
import { isoTimestamp } from '../../lib/serverDateTime.js';
import { sql } from 'kysely';
import { ROOM_CHAT_POLICY_COLUMNS } from '../../lib/roomChatSettingsPolicy.js';
import { prepareRoomPostAckConvergence } from '../../lib/roomPostAckConvergence.js';
import { publishRoomChatPolicyChanged } from '../../lib/roomChatPolicyPublication.js';
import { serializeRoomRecordForViewer } from '../../lib/socketMessageUtils.js';
import { replaceRoomRoleAssignment, removeRoomMember } from '../../lib/roomRoleAssignmentService.js';
import { assertExactHttpBody, assertExactHttpQuery, assertExactObjectFields } from './shared/httpValidation.js';
import { sendConversationAccessDenied, sendRoomMlsAccessMutationBlocked, requireApiRoomAccess, requireApiRoomRoleAssignmentAccess, requireApiRoomRemovalAccess } from './shared/roomAccess.js';
import { normalizePositiveInteger, normalizeOffsetInteger } from './shared/pagination.js';
import { runAuthorityWriteTransaction } from '../../lib/e2eeDelivery/transactionInfra.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction, captureRoomSecurityMutationInTransaction } from '../../lib/e2eeRoomAuthorityTransitions.js';
import { evaluateRoomAccess, requireRoomAccess } from '../../lib/conversationAccessService.js';
import { requireExpectedImpactDigest, prepareRoomAccessMutationInTransaction, finishRoomAccessMutationInTransaction } from '../../lib/roomAccessMutationService.js';

const CHAT_SETTINGS_BODY_FIELDS = Object.freeze([
    'history_transfer_enabled',
    'message_retention_days',
    'max_message_length',
    'allow_file_upload',
    'max_file_size',
    'allow_reactions',
    'allow_replies',
    'allow_edits',
    'edit_time_limit_minutes'
]);
const CHAT_SETTINGS_DTO_FIELDS = Object.freeze([...CHAT_SETTINGS_BODY_FIELDS, 'max_file_size_ceiling']);
const CHAT_POLICY_BODY_FIELDS = Object.freeze(['requiredRoleId', 'expectedImpactDigest']);
const ROOM_CHAT_POLICY_DTO_FIELDS = Object.freeze(['isPrivate', 'requiredRoleId']);
const ROLE_DTO_FIELDS = Object.freeze(['id', 'name', 'description']);
const ROOM_CHAT_POLICY_READ_RESPONSE_DTO_FIELDS = Object.freeze(['room', 'policy', 'roles']);
const ROOM_CHAT_POLICY_UPDATE_RESPONSE_DTO_FIELDS = Object.freeze(['room', 'policy']);
const ROOM_ROLE_ASSIGNMENT_BODY_FIELDS = Object.freeze(['roleId', 'expectedImpactDigest']);
const ROOM_MESSAGE_BODY_FIELDS = Object.freeze(['message', 'message_type', 'reply_to_id', 'metadata']);
const ROOM_MESSAGE_VISIBILITY_BODY_FIELDS = Object.freeze(['hidden', 'reason']);

const normalizeChatSettingsResponse = (settings) => {
    if (!settings) {
        return settings;
    }

    return {
        ...settings,
        history_transfer_enabled: Boolean(settings.history_transfer_enabled),
        allow_file_upload: Boolean(settings.allow_file_upload),
        allow_reactions: Boolean(settings.allow_reactions),
        allow_replies: Boolean(settings.allow_replies),
        allow_edits: Boolean(settings.allow_edits)
    };
};

const serializeChatSettingsDTO = (settings) => assertExactObjectFields(
    normalizeChatSettingsResponse(settings),
    'RoomChatSettingsDTO',
    CHAT_SETTINGS_DTO_FIELDS
);

function serializeRoomChatPolicy(room) {
    return assertExactObjectFields({
        isPrivate: room.is_private === true || room.is_private === 1,
        requiredRoleId: room.required_role_id || null
    }, 'RoomChatPolicyDTO', ROOM_CHAT_POLICY_DTO_FIELDS);
}

function serializeRoleDTO(role, label = 'RoleDTO') {
    const dto = assertExactObjectFields({
        id: role.id,
        name: role.name,
        description: role.description ?? null
    }, label, ROLE_DTO_FIELDS);
    if (typeof dto.id !== 'string' || dto.id.trim().length === 0) {
        throw new TypeError(`${label}.id must be a non-empty string`);
    }
    if (typeof dto.name !== 'string' || dto.name.trim().length === 0) {
        throw new TypeError(`${label}.name must be a non-empty string`);
    }
    if (dto.description !== null && typeof dto.description !== 'string') {
        throw new TypeError(`${label}.description must be a string or null`);
    }
    return dto;
}

function assertRoomChatPolicyReadResponseDTO(response) {
    const dto = assertExactObjectFields(
        response,
        'RoomChatPolicyReadResponseDTO',
        ROOM_CHAT_POLICY_READ_RESPONSE_DTO_FIELDS
    );
    if (!Array.isArray(dto.roles)) {
        throw new TypeError('RoomChatPolicyReadResponseDTO.roles must be an array');
    }
    dto.roles.forEach((role, index) => serializeRoleDTO(role, `RoomChatPolicyReadResponseDTO.roles[${index}]`));
    return dto;
}

function assertRoomChatPolicyUpdateResponseDTO(response) {
    return assertExactObjectFields(
        response,
        'RoomChatPolicyUpdateResponseDTO',
        ROOM_CHAT_POLICY_UPDATE_RESPONSE_DTO_FIELDS
    );
}

const parseRequiredChatSettingsInteger = (settings, fieldName) => {
    const value = settings[fieldName];
    if (!Number.isSafeInteger(value) || value < 0) {
        const error = new TypeError(`${fieldName} must be a non-negative integer`);
        if (['message_retention_days', 'max_message_length', 'edit_time_limit_minutes'].includes(fieldName)) {
            error.code = 'ROOM_CHAT_SETTING_OUT_OF_RANGE';
        }
        throw error;
    }
    return value;
};

const CHAT_SETTINGS_ROOM_TYPES = new Set(['text', 'forum']);

export function buildRoomChatRoutes({
    requireAuthHandler = requireAuth,
    visibilityMessageStore = chatDb,
    visibilityAccessHandler = requireApiRoomAccess,
    visibilityAuditHandler = logEvent
} = {}) {
  return async function roomChatRoutes(fastify) {
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });

    // Get chat settings for a room - requires auth
    fastify.get('/rooms/:roomId/chat-settings', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId }),
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        const { roomId } = request.params;
        
        try {
            assertExactHttpQuery(request, '/rooms/:roomId/chat-settings', []);
            const room = await roomsDb.getRoomById(roomId);
            if (room && (room.is_private === true || room.is_private === 1)) {
                // Private-room chat settings are an admin surface gated by global room.update
                // authority: membership is never required (or revealed), and the settings DTO
                // exposes no members or contents.
                if (!await permChecker.can(request.user.id, 'room.update')) {
                    reply.code(403).send({ error: 'Forbidden' });
                    return;
                }
            } else if (!await requireApiRoomAccess(reply, {
                userId: request.user.id,
                roomId,
                action: 'read',
                surface: 'api.get_room_chat_settings'
            })) {
                return;
            }

            if (!room) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            
            if (!CHAT_SETTINGS_ROOM_TYPES.has(String(room.room_type))) {
                reply.code(400).send({ error: 'Room does not support chat' });
                return;
            }
            
            const chatSettings = await db()
                .selectFrom('rooms')
                .select([
                    'history_transfer_enabled',
                    'message_retention_days',
                    'max_message_length',
                    'allow_file_upload',
                    'max_file_size',
                    'allow_reactions',
                    'allow_replies',
                    'allow_edits',
                    'edit_time_limit_minutes'
                ])
                .where('id', '=', roomId)
                .executeTakeFirst();
            
            reply.send(serializeChatSettingsDTO({ ...chatSettings, max_file_size_ceiling: await getRoomAttachmentMaxPlaintextBytes() }));
        } catch (err) {
            if (err.code === 'ROOM_MAX_FILE_SIZE_OUT_OF_RANGE') {
                reply.code(400).send({ code: err.code, error: err.message, maxFileSizeCeilingBytes: err.maxFileSizeCeilingBytes });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to get chat settings');
            reply.code(500).send({ error: 'Failed to get chat settings' });
        }
    });

    // Update chat settings for a room - requires room.update permission
    fastify.put('/rooms/:roomId/chat-settings', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId }),
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms/:roomId/chat-settings', []);
            const { roomId } = request.params;
            const room = await roomsDb.getRoomById(roomId);
            if (room && (room.is_private === true || room.is_private === 1)) {
                // Private-room chat settings are an admin surface gated by global room.update
                // authority: membership is never required (or revealed), and the settings DTO
                // exposes no members or contents.
                if (!await permChecker.can(request.user.id, 'room.update')) {
                    reply.code(403).send({ error: 'Forbidden' });
                    return;
                }
            } else if (!await requireApiRoomAccess(reply, {
                userId: request.user.id,
                roomId,
                action: 'manage',
                surface: 'api.update_room_chat_settings'
            })) {
                return;
            }
            if (!room) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            const settings = assertExactHttpBody(request, '/rooms/:roomId/chat-settings', CHAT_SETTINGS_BODY_FIELDS);
            if (!CHAT_SETTINGS_ROOM_TYPES.has(String(room.room_type))) {
                reply.code(400).send({ error: 'Room does not support chat' });
                return;
            }

            const parsedSettings = {
                history_transfer_enabled: settings.history_transfer_enabled === true,
                message_retention_days: parseRequiredChatSettingsInteger(settings, 'message_retention_days'),
                max_message_length: parseRequiredChatSettingsInteger(settings, 'max_message_length'),
                allow_file_upload: settings.allow_file_upload === true,
                max_file_size: assertRoomMaxFileSize(settings.max_file_size, 'max_file_size', await getRoomAttachmentMaxPlaintextBytes()),
                allow_reactions: settings.allow_reactions === true,
                allow_replies: settings.allow_replies === true,
                allow_edits: settings.allow_edits === true,
                edit_time_limit_minutes: parseRequiredChatSettingsInteger(settings, 'edit_time_limit_minutes')
            };

            const maxLength = room.room_type === 'forum' ? FORUM_WRITE_LIMITS.messageCharacters : CHAT_MESSAGE_MAX_LENGTH;
            if (parsedSettings.message_retention_days > ROOM_CHAT_SETTING_LIMITS.retentionDaysMax
                || (room.room_type === 'forum' && parsedSettings.message_retention_days !== 0)
                || parsedSettings.max_message_length > maxLength
                || parsedSettings.edit_time_limit_minutes > ROOM_CHAT_SETTING_LIMITS.editTimeLimitMinutesMax) {
                const error = new TypeError('One or more room chat settings are outside the allowed range.');
                error.code = 'ROOM_CHAT_SETTING_OUT_OF_RANGE';
                throw error;
            }

            const settingChanged = (stored, key) => typeof parsedSettings[key] === 'boolean'
                ? parsedSettings[key] !== (stored[key] === true || stored[key] === 1)
                : parsedSettings[key] !== stored[key];
            const policyCommitted = await runAuthorityWriteTransaction(async (trx) => {
                const stored = await trx.selectFrom('rooms').selectAll().where('id', '=', roomId).executeTakeFirstOrThrow();
                if (stored.is_private === true || stored.is_private === 1) {
                    const checker = createPermissionChecker({ cacheMode: 'isolated', queryDb: trx });
                    if (!await checker.can(request.user.id, 'room.update')) {
                        const error = new Error('Forbidden');
                        error.code = CONVERSATION_ACCESS_DENIED_CODE;
                        throw error;
                    }
                    if (parsedSettings.history_transfer_enabled !== (stored.history_transfer_enabled === true || stored.history_transfer_enabled === 1)) {
                        throw new TypeError('History transfer is creation-locked for private rooms');
                    }
                } else {
                    await requireRoomAccess({ userId: request.user.id, roomId, action: 'manage', surface: 'api.update_room_chat_settings', trx });
                }
                const changed = Object.keys(parsedSettings).some((key) => settingChanged(stored, key));
                const policyChanged = ROOM_CHAT_POLICY_COLUMNS.some((key) => settingChanged(stored, key));
                await logEvent({
                    actorId: request.user.id,
                    action: 'CHAT_SETTINGS_UPDATE',
                    targetType: 'room',
                    targetId: roomId,
                    data: {
                        settings,
                        updatedById: request.user.id
                    },
                    queryDb: trx
                });
                if (!changed) return false;
                const authorityChanged = parsedSettings.history_transfer_enabled !== (stored.history_transfer_enabled === true || stored.history_transfer_enabled === 1);
                if (authorityChanged) {
                    await captureRoomSecurityMutationInTransaction(trx, { roomIds: [roomId] });
                    await cancelHeldRoomTurnsInTransaction(trx, { roomIds: [roomId], reason: 'security_cutoff' });
                }
                await trx.updateTable('rooms').set({ ...parsedSettings, ...(policyChanged ? { chat_policy_revision: sql`chat_policy_revision + 1` } : {}), updated_at: new Date() }).where('id', '=', roomId).execute();
                if (authorityChanged) {
                    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [roomId] });
                }
                return policyChanged;
            });

            const schedulePostAck = prepareRoomPostAckConvergence({ operation: 'http-room-chat-settings-update', roomId: String(roomId), tasks: policyCommitted ? [() => publishRoomChatPolicyChanged({ roomId: String(roomId) })] : [] });
            reply.send(assertExactObjectFields({ success: true }, 'RoomChatSettingsUpdateDTO', ['success']));
            schedulePostAck();
        } catch (err) {
            if (err.code === 'ROOM_MAX_FILE_SIZE_OUT_OF_RANGE') {
                reply.code(400).send({ code: err.code, error: err.message, maxFileSizeCeilingBytes: err.maxFileSizeCeilingBytes });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send(err.code === 'ROOM_CHAT_SETTING_OUT_OF_RANGE' ? { error: err.message, code: err.code } : { error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) return;
            if (err.code === CONVERSATION_ACCESS_DENIED_CODE) {
                reply.code(403).send({ error: 'Forbidden' });
                return;
            }
            request.log.error({ err: err }, 'Failed to update chat settings');
            reply.code(500).send({ error: 'Failed to update chat settings' });
        }
    });

    fastify.get('/rooms/:roomId/chat-policy', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
                return;
            }
            await requireApiRoomAccess(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                action: 'manage',
                surface: 'api.get_room_chat_policy'
            });
        }]
    }, async (request, reply) => {
        const { roomId } = request.params;
        try {
            assertExactHttpQuery(request, '/rooms/:roomId/chat-policy', []);
            const room = await roomsDb.getRoomById(roomId);
            if (!room) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            if (room.is_private === true || room.is_private === 1) {
                // private rooms are membership-authoritative (is_private => required_role_id IS
                // NULL); they do not use the RBAC chat policy.
                reply.code(403).send({ error: 'Private rooms do not use RBAC chat policy' });
                return;
            }
            const roles = await rolesDb.getAllRoles();

            reply.send(assertRoomChatPolicyReadResponseDTO({
                room: await serializeRoomRecordForViewer(room, [], request.user.id),
                policy: serializeRoomChatPolicy(room),
                roles: roles.map((role, index) => serializeRoleDTO(role, `RoomChatPolicyReadResponseDTO.roles[${index}]`))
            }));
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to load room chat policy');
            reply.code(500).send({ error: 'Failed to load room chat policy' });
        }
    });

    fastify.put('/rooms/:roomId/chat-policy', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId, 'body.requiredRoleId': nullableId(parseUuidId) }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            await requireApiRoomAccess(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                action: 'manage',
                surface: 'api.update_room_chat_policy'
            });
        }]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms/:roomId/chat-policy', []);
            const { roomId } = request.params;
            const body = assertExactHttpBody(request, '/rooms/:roomId/chat-policy', CHAT_POLICY_BODY_FIELDS);
            const expectedImpactDigest = requireExpectedImpactDigest(body.expectedImpactDigest);
            const requiredRoleId = body.requiredRoleId === null
                ? null
                : (body.requiredRoleId || '');
            const room = await roomsDb.getRoomById(roomId);
            if (!room) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            if (room.is_private === true || room.is_private === 1) {
                reply.code(403).send({ error: 'Private rooms do not use RBAC chat policy' });
                return;
            }
            if (requiredRoleId) {
                const role = await rolesDb.getRoleById(requiredRoleId);
                if (!role) {
                    reply.code(400).send({ error: 'requiredRoleId is not a valid role' });
                    return;
                }
            }
            let effects = null;
            const updatedRoom = await runAuthorityWriteTransaction(async (trx) => {
                await requireRoomAccess({ userId: request.user.id, roomId, action: 'manage', surface: 'api.update_room_chat_policy', trx });
                const current = await trx.selectFrom('rooms').selectAll().where('id', '=', roomId).executeTakeFirstOrThrow();
                if (current.is_private === true || current.is_private === 1) throw new TypeError('Private rooms do not use RBAC chat policy');
                const nextRequiredRoleId = requiredRoleId || null;
                effects = await prepareRoomAccessMutationInTransaction(trx, { expectedImpactDigest, roomIds: [roomId], proposal: { roomPolicy: { roomId, requiredRoleId: nextRequiredRoleId } } });
                if ((current.required_role_id || null) !== nextRequiredRoleId) {
                    await trx.updateTable('rooms').set({ required_role_id: nextRequiredRoleId, updated_at: new Date() }).where('id', '=', roomId).execute();
                    const actorAccess = await evaluateRoomAccess({ userId: request.user.id, roomId, action: 'manage', surface: 'api.update_room_chat_policy', trx });
                    if (!actorAccess.allowed) {
                        const error = new Error('You would lose management of this room. Give yourself the role first, or choose a role you hold.');
                        error.code = 'ROOM_POLICY_REMOVES_ACTOR_MANAGEMENT';
                        throw error;
                    }
                    await finishRoomAccessMutationInTransaction(trx, effects);
                }
                return trx.selectFrom('rooms')
                    .select(['id', 'name', 'room_type', 'encryption_mode', 'private_room_kind', 'max_file_size', 'is_private', 'required_role_id'])
                    .where('id', '=', roomId).executeTakeFirst();
            });
            if (!updatedRoom) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }

            await logEvent({
                actorId: request.user.id,
                action: 'ROOM_CHAT_POLICY_UPDATE',
                targetType: 'room',
                targetId: roomId,
                data: {
                    requiredRoleId: requiredRoleId || null,
                    updatedBy: request.user.id
                }
            });

            reply.send(assertRoomChatPolicyUpdateResponseDTO({
                room: await serializeRoomRecordForViewer(updatedRoom, [], request.user.id),
                policy: serializeRoomChatPolicy(updatedRoom)
            }));
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            request.log.error({ err: err }, 'Failed to save room chat policy');
            reply.code(500).send({ error: 'Failed to save room chat policy' });
        }
    });

    fastify.get('/rooms/:roomId/role-assignments', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
                return;
            }
            await requireApiRoomAccess(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                action: 'manage',
                surface: 'api.list_room_role_assignments'
            });
        }]
    }, async (request, reply) => {
        const { roomId } = request.params;
        try {
            const query = assertExactHttpQuery(request, '/rooms/:roomId/role-assignments', ['limit', 'offset', 'search']);
            const limit = normalizePositiveInteger(query.limit, 50, 200);
            const offset = normalizeOffsetInteger(query.offset);
            const search = query.search ? String(query.search) : null;
            const page = await usersDb.getUsersPage({ search, limit, offset });
            const userIds = page.users.map((user) => user.id);
            const roomRoles = userIds.length > 0
                ? await db()
                    .selectFrom('user_role_scopes as urs')
                    .innerJoin('roles as r', 'r.id', 'urs.role_id')
                    .select([
                        'urs.user_id',
                        'urs.role_id',
                        'r.name as role_name'
                    ])
                    .where('urs.room_id', '=', roomId)
                    .where('urs.user_id', 'in', userIds)
                    .execute()
                : [];
            const assignmentsByUserId = new Map();
            for (const assignment of roomRoles) {
                if (assignmentsByUserId.has(String(assignment.user_id))) {
                    throw new Error(`Multiple room-role assignments found for user ${assignment.user_id}`);
                }
                assignmentsByUserId.set(String(assignment.user_id), {
                    roleId: assignment.role_id,
                    roleName: assignment.role_name
                });
            }

            const removals = await db().selectFrom('room_member_removals as removal')
                .innerJoin('user as target', 'target.id', 'removal.user_id')
                .leftJoin('user_profiles as target_profile', 'target_profile.user_id', 'target.id')
                .leftJoin('user as remover', 'remover.id', 'removal.removed_by_user_id')
                .leftJoin('user_profiles as remover_profile', 'remover_profile.user_id', 'remover.id')
                .leftJoin('roles as previous_role', 'previous_role.id', 'removal.previous_role_id')
                .select(['removal.user_id', 'removal.removed_at', 'removal.previous_role_id',
                    'target.name as target_name', 'target_profile.display_name as target_label',
                    'remover.name as remover_name', 'remover_profile.display_name as remover_label', 'previous_role.name as role_name'])
                .where('removal.room_id', '=', roomId).orderBy('removal.removed_at', 'asc').execute();
            const removedMembers = removals.map(row => ({
                userId: row.user_id, label: row.target_label || row.target_name,
                removedAt: isoTimestamp(row.removed_at, 'room member removal removed_at'), removedByLabel: row.remover_label || row.remover_name,
                previousRole: row.previous_role_id === null ? null : { roleId: row.previous_role_id, roleName: row.role_name }
            }));
            reply.send({
                removedMembers,
                users: page.users.map((user) => ({
                    ...user,
                    roomRole: assignmentsByUserId.get(String(user.id)) || null
                })),
                pagination: {
                    total: page.total,
                    limit: page.limit,
                    offset: page.offset
                }
            });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to load room role assignments');
            reply.code(500).send({ error: 'Failed to load room role assignments' });
        }
    });

    fastify.put('/rooms/:roomId/role-assignments/:userId', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId, 'params.userId': parseBetterAuthId, 'body.roleId': nullableId(parseUuidId) }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            await requireApiRoomRoleAssignmentAccess(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                surface: 'api.update_room_role_assignment'
            });
        }]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms/:roomId/role-assignments/:userId', []);
            const { roomId, userId } = request.params;
            const body = assertExactHttpBody(
                request,
                '/rooms/:roomId/role-assignments/:userId',
                ROOM_ROLE_ASSIGNMENT_BODY_FIELDS
            );
            const roleId = body.roleId === null ? null : (body.roleId || '');
            await replaceRoomRoleAssignment({
                actorUserId: request.user.id,
                userId,
                roomId,
                roleId,
                expectedImpactDigest: requireExpectedImpactDigest(body.expectedImpactDigest),
                surface: 'api.update_room_role_assignment'
            });
            await logEvent({
                actorId: request.user.id,
                action: 'ROOM_ROLE_SAVE',
                targetType: 'room',
                targetId: roomId,
                data: {
                    targetUserId: userId,
                    roleId: roleId || null,
                    savedBy: request.user.id
                }
            });

            reply.send({ success: true });
        } catch (err) {
            if (err.code === 'ROOM_ROLE_TARGET_NOT_FOUND' || err.code === 'ROOM_ROLE_ROOM_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            if (err.code === 'ROOM_ROLE_UNKNOWN_ROLE') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            if (err.code === CONVERSATION_ACCESS_DENIED_CODE) {
                sendConversationAccessDenied(reply, err);
                return;
            }
            if (err.code === 'ROOM_ROLE_PRIVATE_UNSUPPORTED') {
                reply.code(403).send({ code: err.code, error: err.message });
                return;
            }
            if (err.code === 'ACCOUNT_DELETION_PENDING') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            request.log.error({ err: err }, 'Failed to save room role assignment');
            reply.code(500).send({ error: 'Failed to save room role assignment' });
        }
    });

    fastify.put('/rooms/:roomId/removed-members/:userId', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId, 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            await requireApiRoomRemovalAccess(rep, {
                actorUserId: req.user.id,
                targetUserId: req.params.userId,
                roomId: req.params.roomId,
                surface: 'api.remove_room_member'
            });
        }]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms/:roomId/removed-members/:userId', []);
            const { roomId, userId } = request.params;
            const body = assertExactHttpBody(
                request,
                '/rooms/:roomId/removed-members/:userId',
                ['expectedImpactDigest']
            );
            await removeRoomMember({
                actorUserId: request.user.id, userId, roomId,
                expectedImpactDigest: requireExpectedImpactDigest(body.expectedImpactDigest),
                surface: 'api.remove_room_member'
            });

            reply.send({ success: true });
        } catch (err) {
            if (err.code === 'ROOM_ROLE_TARGET_NOT_FOUND' || err.code === 'ROOM_ROLE_ROOM_NOT_FOUND') {
                reply.code(404).send({ code: err.code, error: err.message });
                return;
            }
            if (err.code === 'ROOM_ROLE_UNKNOWN_ROLE') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            if (err.code === CONVERSATION_ACCESS_DENIED_CODE) {
                sendConversationAccessDenied(reply, err);
                return;
            }
            if (err.code === 'ROOM_ROLE_PRIVATE_UNSUPPORTED') {
                reply.code(403).send({ code: err.code, error: err.message });
                return;
            }
            if (err.code === 'ACCOUNT_DELETION_PENDING') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            request.log.error({ err: err }, 'Failed to save room role assignment');
            reply.code(500).send({ error: 'Failed to save room role assignment' });
        }
    });

    // Get messages from a room (text rooms only)
    fastify.get('/rooms/:roomId/messages', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId, 'query.before': parseSequenceIdText, 'query.after': parseSequenceIdText }),
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        const { roomId } = request.params;
        
        try {
            const query = assertExactHttpQuery(request, '/rooms/:roomId/messages', ['limit', 'before', 'after']);
            const { limit = 50, before, after } = query;
            void limit;
            void before;
            void after;
            if (!await requireApiRoomAccess(reply, {
                userId: request.user.id,
                roomId,
                action: 'read',
                surface: 'api.get_room_messages'
            })) {
                return;
            }

            // Check if room exists and is text.
            const room = await roomsDb.getRoomById(roomId);
            if (!room) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            
            if (room.room_type !== 'text') {
                reply.code(400).send({ error: 'Room does not support text chat' });
                return;
            }

            reply.code(400).send({
                code: 'ENCRYPTED_ROOM_REQUIRES_MLS_ROOM_TRANSPORT',
                error: 'Encrypted text rooms require room conversation MLS transport',
                roomId
            });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to fetch room messages');
            if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
                reply.code(403).send({ error: 'Forbidden' });
                return;
            }
            reply.code(500).send({ error: 'Failed to fetch messages' });
        }
    });

    // Send message to a room (text rooms only)
    fastify.post('/rooms/:roomId/messages', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId, 'body.reply_to_id': nullableId(parseSequenceId) }),
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms/:roomId/messages', []);
            const { roomId } = request.params;
            const { message, message_type, reply_to_id, metadata } = assertExactHttpBody(
                request,
                '/rooms/:roomId/messages',
                ROOM_MESSAGE_BODY_FIELDS
            );
            void message;
            void message_type;
            void reply_to_id;
            void metadata;

            if (!await requireApiRoomAccess(reply, {
                userId: request.user.id,
                roomId,
                action: 'send',
                surface: 'api.post_room_message'
            })) {
                return;
            }

            // Check if room exists and is text.
            const room = await roomsDb.getRoomById(roomId);
            if (!room) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            
            if (room.room_type !== 'text') {
                reply.code(400).send({ error: 'Room does not support text chat' });
                return;
            }

            reply.code(400).send({
                code: 'ENCRYPTED_ROOM_REQUIRES_MLS_ROOM_TRANSPORT',
                error: 'Encrypted text rooms require room conversation MLS transport',
                roomId
            });
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to send message');
            if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
                reply.code(403).send({ error: 'Forbidden' });
                return;
            }
            reply.code(500).send({ error: 'Failed to send message' });
        }
    });

    // Hide/unhide message (moderation)
    fastify.patch('/chat/messages/:messageId/visibility', {
        preValidation: httpIdValidation({ 'params.messageId': parseSequenceIdText }),
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        const { messageId } = request.params;
        try {
            const { hidden, reason } = assertExactHttpBody(
                request,
                '/chat/messages/:messageId/visibility',
                ROOM_MESSAGE_VISIBILITY_BODY_FIELDS,
                { requiredFields: ['hidden'] }
            );
            if (typeof hidden !== 'boolean') {
                reply.code(400).send({ error: 'hidden must be a boolean' });
                return;
            }
            const existingMessage = await visibilityMessageStore.getMessageById(messageId);
            if (!existingMessage) {
                reply.code(404).send({ error: 'Message not found' });
                return;
            }
            if (!await visibilityAccessHandler(reply, {
                userId: request.user.id,
                roomId: existingMessage.room_id,
                action: 'moderate',
                surface: 'api.update_chat_message_visibility'
            })) {
                return;
            }

            const message = await visibilityMessageStore.hideMessage(
                messageId, 
                hidden, 
                hidden ? request.user.id : null
            );
            
            if (!message) {
                reply.code(404).send({ error: 'Message not found' });
                return;
            }
            
            // Audit log
            await visibilityAuditHandler({
                actorId: request.user.id,
                action: hidden ? 'CHAT_MESSAGE_HIDE' : 'CHAT_MESSAGE_UNHIDE',
                targetType: 'chat_message',
                targetId: messageId,
                data: {
                    roomId: message.room_id,
                    reason: reason || null
                }
            });
            
            reply.send(assertExactObjectFields({ success: true }, 'RoomMessageVisibilityUpdateDTO', ['success']));
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            request.log.error({ err: err }, 'Failed to update message visibility');
            reply.code(500).send({ error: 'Failed to update message visibility' });
        }
    });
  };
}

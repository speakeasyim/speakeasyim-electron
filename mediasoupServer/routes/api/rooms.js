import { httpIdValidation } from './shared/httpValidation.js';
import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { requireRoomRenameAccess } from '../../lib/conversationAccessService.js';
import { parseUuidId } from '../../../shared/idFamilyContract.mjs';
// Room lifecycle CRUD routes: admin and authenticated room listing, create,
// rename, and delete with in-memory mediasoup room synchronization and
// rooms-changed broadcasts. Registered by the parent apiRoutes plugin with
// no prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import { logEvent } from '../../lib/auditDb.js';
import roomsDb, { ROOM_NAME_EXISTS_CODE } from '../../lib/roomsDb.js';
import {
    RoomLifecycleError,
    createRoomWithLiveRuntime,
    disableRoomWithLiveTeardown,
    renameRoomWithLiveSync
} from '../../lib/roomLifecycleService.js';
import { prepareRoomPostAckConvergence } from '../../lib/roomPostAckConvergence.js';
import {
    broadcastRoomsChanged,
    buildListedRoomsSnapshotForViewer,
    buildAdminRoomsList,
    serializeRoomRecordForViewer
} from '../../lib/socketMessageUtils.js';
import { assertExactHttpBody, assertExactHttpQuery } from './shared/httpValidation.js';
import {
    requireApiRoomDeletionAccess,
    sendConversationAccessDenied,
    sendRoomMlsAccessMutationBlocked
} from './shared/roomAccess.js';

const CREATE_ROOM_BODY_FIELDS = Object.freeze(['name', 'roomType']);
const UPDATE_ROOM_BODY_FIELDS = Object.freeze(['name']);

export function buildRoomRoutes({ requireAuthHandler = requireAuth } = {}) {
  return async function roomRoutes(fastify) {
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });

    // Admin room listing: every room on the server, unfiltered by the caller's
    // own view access, so the management UI and the dashboard count agree.
    fastify.get('/admin/rooms', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const rooms = await buildAdminRoomsList();
        return { rooms };
    });

    // Authenticated room listing. Access filtering is by canonical rooms.id.
    fastify.get('/rooms', {
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms', []);
        } catch (err) {
            reply.code(400).send({ error: err.message });
            return;
        }
        const { rooms } = await buildListedRoomsSnapshotForViewer(request.user.id);

        return {
            rooms,
            authenticated: true
        };
    });

    // Create a new room - requires room.create permission
    fastify.post('/rooms', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            // Check permission directly
            const allowed = await permChecker.can(req.user.id, 'room.create');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms', []);
            const { name, roomType } = assertExactHttpBody(request, '/rooms', CREATE_ROOM_BODY_FIELDS);
            const normalizedRoomType = roomType;
            if (typeof name !== 'string' || name.trim().length === 0) {
                reply.code(400).send({ error: 'Room name is required' });
                return;
            }

            if (!['voice', 'text', 'forum'].includes(normalizedRoomType)) {
                reply.code(400).send({ error: 'Invalid room type. Must be voice, text, or forum' });
                return;
            }

            const newRoom = await createRoomWithLiveRuntime(name, normalizedRoomType, {
                createdBy: request.user.id
            }, (trx, newRoom) => logEvent({
                actorId: request.user.id,
                action: 'ROOM_CREATE',
                targetType: 'room',
                targetId: newRoom.id,
                data: {
                    roomName: newRoom.name,
                    roomType: normalizedRoomType,
                    requestedRoomType: roomType,
                    createdById: request.user.id
                },
                queryDb: trx
            }));

            const schedulePostAck = prepareRoomPostAckConvergence({
                operation: 'http-room-create',
                roomId: String(newRoom.id),
                tasks: [() => broadcastRoomsChanged({ reason: 'room-created', roomId: String(newRoom.id) })]
            });
            reply.code(201).send({
                room: await serializeRoomRecordForViewer(newRoom, [], request.user.id)
            });
            schedulePostAck();
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (err?.code === ROOM_NAME_EXISTS_CODE) {
                reply.code(409).send({ error: 'Room name already exists', code: ROOM_NAME_EXISTS_CODE });
                return;
            }
            request.log.error({ err }, 'Failed to create room');
            reply.code(500).send({ error: 'Failed to create room' });
        }
    });

    // Update an existing room - requires room.update permission
    fastify.patch('/rooms/:roomId', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId }),
        preHandler: requireAuthHandler
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, '/rooms/:roomId', []);
            const { roomId } = request.params;
            const { name } = assertExactHttpBody(request, '/rooms/:roomId', UPDATE_ROOM_BODY_FIELDS);
            if (typeof name !== 'string' || name.trim().length === 0) {
                reply.code(400).send({ error: 'Room name is required' });
                return;
            }
            // One sequencer owns the durable rename plus the live-room name sync.
            const { room: updated } = await renameRoomWithLiveSync(roomId, name.trim(),
                (trx) => requireRoomRenameAccess({ userId: request.user.id, roomId, surface: 'api.update_room', trx }),
                (trx) => logEvent({
                actorId: request.user.id,
                action: 'ROOM_UPDATE',
                targetType: 'room',
                targetId: roomId,
                data: {
                    newName: name.trim(),
                    updatedById: request.user.id
                },
                queryDb: trx
            }));

            const schedulePostAck = prepareRoomPostAckConvergence({
                operation: 'http-room-update',
                roomId: String(roomId),
                tasks: [() => broadcastRoomsChanged({ reason: 'room-updated', roomId: String(roomId) })]
            });
            reply.send({ room: await serializeRoomRecordForViewer(updated, [], request.user.id) });
            schedulePostAck();
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (err instanceof RoomLifecycleError && err.code === 'ROOM_RENAME_NOT_FOUND') {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            if (err?.code === ROOM_NAME_EXISTS_CODE) {
                reply.code(409).send({ error: 'Room name already exists', code: ROOM_NAME_EXISTS_CODE });
                return;
            }
            if (err?.code === CONVERSATION_ACCESS_DENIED_CODE) {
                sendConversationAccessDenied(reply, err);
                return;
            }
            request.log.error({ err }, 'Failed to update room');
            reply.code(500).send({ error: 'Failed to update room' });
        }
    });

    // Delete (disable) a room - requires room.delete permission
    fastify.delete('/rooms/:roomId', {
        preValidation: httpIdValidation({ 'params.roomId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            await requireApiRoomDeletionAccess(rep, {
                userId: req.user.id,
                roomId: req.params.roomId,
                surface: 'api.delete_room'
            });
        }]
    }, async (request, reply) => {
        const { roomId } = request.params;
        try {
            assertExactHttpQuery(request, '/rooms/:roomId', []);
            const existingRoom = await roomsDb.getRoomById(roomId);
            if (!existingRoom) {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            // One sequencer owns the durable soft delete plus the live-room teardown. A close
            // failure surfaces as RoomLifecycleError('ROOM_DELETE_CLOSE_FAILED') instead of being
            // swallowed, so a leaked live room can never masquerade as a clean 204.
            await disableRoomWithLiveTeardown(roomId, (trx, deleted) => logEvent({
                actorId: request.user.id,
                action: 'ROOM_DELETE',
                targetType: 'room',
                targetId: roomId,
                data: {
                    deletedById: request.user.id,
                    roomName: deleted.name
                },
                queryDb: trx
            }));

            const schedulePostAck = prepareRoomPostAckConvergence({
                operation: 'http-room-delete',
                roomId: String(roomId),
                tasks: [() => broadcastRoomsChanged({ reason: 'room-deleted', roomId: String(roomId) })]
            });
            reply.code(204).send();
            schedulePostAck();
        } catch (err) {
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (err instanceof RoomLifecycleError && err.code === 'ROOM_DELETE_NOT_FOUND') {
                reply.code(404).send({ error: 'Room not found' });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            request.log.error({ err: err }, 'Failed to delete room');
            reply.code(500).send({ error: 'Failed to delete room' });
        }
    });
  };
}

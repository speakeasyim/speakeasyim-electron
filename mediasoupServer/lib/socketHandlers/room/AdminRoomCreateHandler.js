import { assertRoomMaxFileSize } from '../../../../shared/roomDtoContract.mjs';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { logEvent } from '../../auditDb.js';
import { broadcastRoomsChanged, serializeRoomRecordForViewer } from '../../socketMessageUtils.js';
import { createRoomWithLiveRuntime } from '../../roomLifecycleService.js';
import rolesDb from '../../rolesDb.js';
import { createPermissionChecker } from '../../rbac.js';
import { db } from '../../kyselyDb.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import {
    assertNoForbiddenRoomDTOFields
} from '../../../../shared/roomDtoForbiddenFields.mjs';
import { getRoomAttachmentMaxPlaintextBytes } from '../../roomAttachmentPolicy.js';
import { prepareRoomPostAckConvergence } from '../../roomPostAckConvergence.js';

const ADMIN_CREATE_ROOM_FIELDS = Object.freeze(['roomName', 'roomType', 'options']);
const ADMIN_CREATE_ROOM_OPTION_FIELDS = Object.freeze([
    'maxParticipants',
    'maxFileSize',
    'isPrivate',
    'requiredRoleId',
    'historyTransferEnabled'
]);
const ADMIN_CREATE_ROOM_TYPES = Object.freeze(['voice', 'text', 'forum']);

function assertExactAdminCreateRoomOptions(options, maxFileSizeCeilingBytes) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('adminCreateRoom data.options must be an object');
    }

    assertNoForbiddenRoomDTOFields(options, 'adminCreateRoom data.options', { recursive: true });

    const allowed = new Set(ADMIN_CREATE_ROOM_OPTION_FIELDS);
    const unsupported = Object.keys(options).filter((fieldName) => !allowed.has(fieldName));
    if (unsupported.length > 0) {
        throw new Error(`adminCreateRoom data.options contains unsupported field(s): ${unsupported.join(', ')}`);
    }

    const normalized = {};
    if (Object.prototype.hasOwnProperty.call(options, 'maxParticipants')) {
        const maxParticipants = Number(options.maxParticipants);
        if (!Number.isSafeInteger(maxParticipants) || maxParticipants <= 0) {
            throw new Error('adminCreateRoom data.options.maxParticipants must be a positive safe integer');
        }
        normalized.maxParticipants = maxParticipants;
    }
    if (Object.prototype.hasOwnProperty.call(options, 'maxFileSize')) {
        normalized.maxFileSize = assertRoomMaxFileSize(options.maxFileSize, 'adminCreateRoom data.options.maxFileSize', maxFileSizeCeilingBytes);
    }
    if (Object.prototype.hasOwnProperty.call(options, 'isPrivate')) {
        if (typeof options.isPrivate !== 'boolean') {
            throw new Error('adminCreateRoom data.options.isPrivate must be boolean');
        }
        normalized.isPrivate = options.isPrivate;
    }
    if (Object.prototype.hasOwnProperty.call(options, 'requiredRoleId')) {
        if (options.requiredRoleId !== null && (typeof options.requiredRoleId !== 'string' || !options.requiredRoleId)) {
            throw new Error('adminCreateRoom data.options.requiredRoleId must be a non-empty string or null');
        }
        normalized.requiredRoleId = options.requiredRoleId === null
            ? null
            : options.requiredRoleId;
    }
    if (Object.prototype.hasOwnProperty.call(options, 'historyTransferEnabled')) {
        if (typeof options.historyTransferEnabled !== 'boolean') {
            throw new Error('adminCreateRoom data.options.historyTransferEnabled must be boolean');
        }
        normalized.historyTransferEnabled = options.historyTransferEnabled;
    }

    return normalized;
}

/**
 * Handler for adminCreateRoom WebSocket message
 * Creates new rooms with proper configuration and MediaSoup setup
 */
export class AdminRoomCreateHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'AdminRoomCreateHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ADMIN_ROOM_WRITE;
        this.requiredPermissions = ['room.create'];
        this.requireAuth = true;
        this.auditLog = false;
    }

    /**
     * Validate message data structure for room creation
     * 
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @throws {Error} If message validation fails
     * @protected
     */
    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        
        const data = assertExactSocketData(message, 'adminCreateRoom', ADMIN_CREATE_ROOM_FIELDS);
        assertNoForbiddenRoomDTOFields(data, 'adminCreateRoom data', { recursive: true });

        if (typeof data.roomName !== 'string' || data.roomName.trim().length === 0) {
            throw new Error('adminCreateRoom data.roomName must be a non-empty string');
        }

        if (!ADMIN_CREATE_ROOM_TYPES.includes(data.roomType)) {
            throw new Error(`adminCreateRoom data.roomType must be one of: ${ADMIN_CREATE_ROOM_TYPES.join(', ')}`);
        }

        assertExactAdminCreateRoomOptions(data.options, await getRoomAttachmentMaxPlaintextBytes());
    }

    /**
     * Execute room creation logic
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} Created room data
     */
    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;

        const { roomName, roomType, options } = message.data;
        const normalizedRoomType = roomType;
        const roomOptions = assertExactAdminCreateRoomOptions(options, await getRoomAttachmentMaxPlaintextBytes());
        if (Object.prototype.hasOwnProperty.call(roomOptions, 'historyTransferEnabled') && normalizedRoomType !== 'text') {
            throw new Error('adminCreateRoom historyTransferEnabled is only supported for text rooms');
        }
        if (roomOptions.isPrivate === true) {
                throw new Error('adminCreateRoom does not support private rooms; use createPrivateConversation');
        }
        if (roomOptions.requiredRoleId) {
            const role = await rolesDb.getRoleById(roomOptions.requiredRoleId);
            if (!role) {
                throw new Error('adminCreateRoom data.options.requiredRoleId is not a valid role');
            }
            const checker = createPermissionChecker({ cacheMode: 'isolated', queryDb: db() });
            if (!await checker.hasRole(user.id, role.id, null)) {
                const error = new Error(`You do not hold ${role.name}. Give yourself that role first, or choose a role you hold.`);
                error.code = 'ROOM_POLICY_REMOVES_ACTOR_MANAGEMENT';
                throw error;
            }
        }
        
        // The room is acked only after both the durable row and the live
        // runtime exist; a runtime failure rolls the row back and throws.
        const newRoom = await createRoomWithLiveRuntime(roomName, normalizedRoomType, {
            ...roomOptions,
            createdBy: user.id
        }, (trx, room) => logEvent({
            actorId: context.user.id, action: 'ws.admin_create_room', targetType: 'room',
            targetId: room.id, data: { roomName: room.name, roomType: room.room_type, handlerName: this.handlerName }, queryDb: trx
        }));
        const createdRoomDTO = await serializeRoomRecordForViewer(newRoom, [], user.id);
        const result = {
            ...createdRoomDTO,
            createdBy: user.id
        };

        const schedulePostAck = prepareRoomPostAckConvergence({
            operation: 'admin-room-create',
            roomId: result.roomId,
            tasks: [() => broadcastRoomsChanged({})]
        });
        await this.sendSuccess(socket, {
            event: 'adminRoomCreated',
            data: createdRoomDTO,
            id: messageId
        });
        schedulePostAck();
        return result;
    }
}

export default AdminRoomCreateHandler;

/*
Example usage test:
===================

const handler = new AdminRoomCreateHandler();
const mockSocket = { 
    user: { id: 'admin123', email: 'admin@example.com' },
    send: (data) => console.log('Sent:', data)
};
const mockMessage = {
    event: 'adminCreateRoom',
    id: 'msg123',
    data: {
        roomName: 'Test Room',
        roomType: 'voice',
        options: {
            maxParticipants: 20,
            maxFileSize: 5242880,
            isPrivate: false
        }
    }
};
const mockContext = {
    user: mockSocket.user,
    permissions: { can: () => Promise.resolve(true) }
};

// This would call the handler
// await handler.handle(mockSocket, mockMessage, mockContext);
*/

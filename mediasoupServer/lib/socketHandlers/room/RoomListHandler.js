import { BaseHandler } from '../base/BaseHandler.js';
import { logAudit } from '../../auditLogger.js';
import { buildListedRoomsSnapshotForViewer } from '../../socketMessageUtils.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertExactListedRoomsDTO } from '../../../../shared/roomDtoContract.mjs';

export class RoomListHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'RoomListHandler';
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = true;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_DIRECTORY_READ;
    }

    getMetadata() {
        return {
            event: 'getAllRooms',
            category: 'room',
            description: 'List rooms visible to the authenticated user',
            requiresAuth: true,
            requiredPermissions: [],
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        assertExactSocketData(message, 'getAllRooms', [], { requiredFields: [] });
    }

    async execute(socket, message, context) {
        const user = socket.user;
        const listing = assertExactListedRoomsDTO(await buildListedRoomsSnapshotForViewer(user.id), 'getAllRooms listedRooms');

        // Send response to client
        await this.sendSuccess(socket, {
            event: 'listedRooms',
            message: 'Returning list of rooms',
            data: listing,
            id: message.id
        });

        // Log audit event
        await logAudit({ 
            actorId: user.id, 
            action: 'ws.get_all_rooms', 
            targetType: 'system', 
            targetId: null, 
            data: { roomCount: listing.rooms.length } 
        });

        return { roomCount: listing.rooms.length };
    }
}

export default RoomListHandler;

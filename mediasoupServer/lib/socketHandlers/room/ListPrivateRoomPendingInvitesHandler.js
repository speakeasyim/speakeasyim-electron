import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { listPendingPrivateRoomAdmissionInvitesForRoom } from '../../privateRoomMembershipReadService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import {
    assertPrivateRoomPendingInvitePageRequest,
    normalizePendingPrivateRoomInvitePageDTO,
    PRIVATE_ROOM_PENDING_INVITE_PAGE_REQUEST_FIELDS
} from '../../../../shared/chatDtoContract.mjs';

export class ListPrivateRoomPendingInvitesHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'ListPrivateRoomPendingInvitesHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'listPrivateRoomPendingInvites',
            category: 'room',
            description: 'List pending private-room invites for the authenticated target user',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'listPrivateRoomPendingInvites',
            PRIVATE_ROOM_PENDING_INVITE_PAGE_REQUEST_FIELDS
        );
        assertPrivateRoomPendingInvitePageRequest(data, 'listPrivateRoomPendingInvites data');
    }

    async execute(socket, message, context) {
        const actorUserId = context.user.id;
        if (!actorUserId) {
            throw new Error('listPrivateRoomPendingInvites requires authenticated user id');
        }
        const pageRequest = assertPrivateRoomPendingInvitePageRequest(
            message.data,
            'listPrivateRoomPendingInvites data'
        );
        const page = await listPendingPrivateRoomAdmissionInvitesForRoom({
            actorUserId,
            ...pageRequest
        });
        const data = normalizePendingPrivateRoomInvitePageDTO(page, 'PendingPrivateRoomInvitesListedDTO');
        await this.sendSuccess(socket, {
            event: 'privateRoomPendingInvitesListed',
            data,
            id: message.id
        });
        return data;
    }
}

export default ListPrivateRoomPendingInvitesHandler;

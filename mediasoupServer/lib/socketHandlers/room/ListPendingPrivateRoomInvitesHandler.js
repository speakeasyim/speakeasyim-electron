import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { listPendingPrivateRoomAdmissionInvitesForUser } from '../../privateRoomMembershipReadService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import {
    assertPendingPrivateRoomInvitePageRequest,
    normalizePendingPrivateRoomInvitePageDTO,
    PENDING_PRIVATE_ROOM_INVITE_PAGE_REQUEST_FIELDS
} from '../../../../shared/chatDtoContract.mjs';

export class ListPendingPrivateRoomInvitesHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'ListPendingPrivateRoomInvitesHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'listPendingPrivateRoomInvites',
            category: 'room',
            description: 'List pending private-room invites for the authenticated target user',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'listPendingPrivateRoomInvites',
            PENDING_PRIVATE_ROOM_INVITE_PAGE_REQUEST_FIELDS
        );
        assertPendingPrivateRoomInvitePageRequest(data, 'listPendingPrivateRoomInvites data');
    }

    async execute(socket, message, context) {
        const targetUserId = (context.user?.id || '');
        if (!targetUserId) {
            throw new Error('listPendingPrivateRoomInvites requires authenticated user id');
        }
        const pageRequest = assertPendingPrivateRoomInvitePageRequest(
            message.data,
            'listPendingPrivateRoomInvites data'
        );
        const page = await listPendingPrivateRoomAdmissionInvitesForUser({
            targetUserId,
            ...pageRequest
        });
        const data = normalizePendingPrivateRoomInvitePageDTO(page, 'PendingPrivateRoomInvitesListedDTO');
        data.invites.forEach((invite, index) => {
            if (invite.targetUserId !== targetUserId) {
                throw new Error(`PendingPrivateRoomInvitesListedDTO.invites[${index}].targetUserId must match authenticated user`);
            }
        });
        await this.sendSuccess(socket, {
            event: 'pendingPrivateRoomInvitesListed',
            data,
            id: message.id
        });
        return data;
    }
}

export default ListPendingPrivateRoomInvitesHandler;

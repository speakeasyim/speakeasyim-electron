import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { listActivePrivateRoomMemberUserIdsForInviteFanout } from '../../privateRoomMembershipReadService.js';
import { withPrivateRoomMembershipMutation } from '../../privateRoomMembership/mutationKernel.js';
import { endPendingRoomAdmissionAuthorization } from '../../privateRoomMembership/roomAdmissionAuthorization.js';
import { broadcastE2eeEventToUser } from '../../e2eeSocketEvents.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { END_PENDING_PRIVATE_ROOM_INVITE_REQUEST_FIELDS, assertEndPendingPrivateRoomInviteRequest, normalizePendingPrivateRoomInviteEndedDTO } from '../../../../shared/chatDtoContract.mjs';
import Logger from '../../Logger.js';

const logger = new Logger('EndPendingPrivateRoomInviteHandler');
export class EndPendingPrivateRoomInviteHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'EndPendingPrivateRoomInviteHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
    }
    getMetadata() {
        return { event: 'endPendingPrivateRoomInvite', category: 'room', description: 'Decline or cancel a pending invitation', requiresAuth: true };
    }
    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        assertEndPendingPrivateRoomInviteRequest(assertExactSocketData(message, 'endPendingPrivateRoomInvite', END_PENDING_PRIVATE_ROOM_INVITE_REQUEST_FIELDS));
    }
    async execute(socket, message, context) {
        const { roomId, targetUserId } = assertEndPendingPrivateRoomInviteRequest(message.data);
        const actorUserId = context.user.id;
        const ended = await withPrivateRoomMembershipMutation({
            roomId, actorUserId, operationKind: actorUserId === targetUserId ? 'self_leave' : 'remove_member',
            evidence: { effect: 'invite_end', targetUserId },
            fn: ctx => endPendingRoomAdmissionAuthorization(ctx, { targetUserId })
        });
        const data = normalizePendingPrivateRoomInviteEndedDTO({ roomId: ended.roomId, authorizationId: ended.authorizationId, targetUserId: ended.targetUserId, disposition: ended.disposition });
        await this.sendSuccess(socket, { event: 'pendingPrivateRoomInviteEnded', data, id: message.id });
        setImmediate(async () => {
            try {
                const members = await listActivePrivateRoomMemberUserIdsForInviteFanout({ roomId });
                for (const member of members) await broadcastE2eeEventToUser({ userId: member.user_id, event: 'pendingPrivateRoomInviteEnded', data });
            } catch (error) {
                logger.error('Invitation end fanout failed after ACK', { roomId, error: error.message });
            }
        });
        return data;
    }
}
export default EndPendingPrivateRoomInviteHandler;

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { db } from '../../kyselyDb.js';
import { requireRoomRoleAssignmentAccess } from '../../conversationAccessService.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { replaceRoomRoleAssignment } from '../../roomRoleAssignmentService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertRoomMemberDTO } from './chatResponseValidation.js';

const ROLE_NAME_BY_INPUT = Object.freeze({
    admin: 'Admin',
    moderator: 'Moderator',
    member: 'Member',
    guest: 'Guest'
});

function normalizeRoomId(value) {
    const roomId = (value || '');
    if (!roomId) {
        throw new Error('grantRoomPolicyMember requires roomId');
    }
    return roomId;
}

function normalizeUserId(value) {
    const userId = (value || '');
    if (!userId) {
        throw new Error('grantRoomPolicyMember requires userId');
    }
    return userId;
}

function normalizeRole(value) {
    const normalized = String(value || '').trim().toLowerCase();
    const roleName = ROLE_NAME_BY_INPUT[normalized];
    if (!roleName) {
        throw new Error('grantRoomPolicyMember role must be admin, moderator, member, or guest');
    }
    return roleName;
}

function resolveUserDisplayName({ displayName, userName, userId }) {
    const profileDisplayName = String(displayName ?? '').trim();
    if (profileDisplayName) {
        return profileDisplayName;
    }
    const accountName = String(userName ?? '').trim();
    if (accountName) {
        return accountName;
    }
    throw new Error(`grantRoomPolicyMember target user is missing required name: ${userId}`);
}

async function requireActiveUser(userId) {
    const user = await db()
        .selectFrom('user as u')
        .leftJoin('user_profiles as up', 'up.user_id', 'u.id')
        .select(['u.id as id', 'up.display_name as display_name', 'u.name as user_name', 'up.status as status'])
        .where('u.id', '=', userId)
        .executeTakeFirst();
    if (!user || user.status !== 'ACTIVE') {
        throw new Error(`grantRoomPolicyMember target user is not active: ${userId}`);
    }
    return user;
}

// private rooms are membership-authoritative (is_private => required_role_id IS NULL), so
// room-scoped RBAC role assignment does not apply. Reject AFTER the generic access gate so a
// non-member still gets the normal 'private_room_membership_required' denial and learns nothing
// private-room-specific.
async function rejectPrivateRoom(roomId) {
    const room = await db()
        .selectFrom('rooms')
        .select(['is_private'])
        .where('id', '=', roomId)
        .executeTakeFirst();
    if (room && (room.is_private === true || room.is_private === 1)) {
        throw new Error('grantRoomPolicyMember is not supported for private rooms');
    }
}

export class GrantRoomPolicyMemberHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = true;
        this.handlerName = 'GrantRoomPolicyMemberHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CHAT_WRITE;
    }

    getMetadata() {
        return {
            event: 'grantRoomPolicyMember',
            category: 'chat',
            description: 'Grant a room-scoped RBAC role using canonical roomId',
            requiresAuth: true
        };
    }

    async validateMessage(message) {
        await super.validateMessage(message, {});
        const data = assertExactSocketData(message, 'grantRoomPolicyMember', ['roomId', 'userId', 'role']);
        normalizeRoomId(data.roomId);
        normalizeUserId(data.userId);
        normalizeRole(data.role);
    }

    async execute(socket, message, context) {
        const roomId = normalizeRoomId(message.data.roomId);
        const userId = normalizeUserId(message.data.userId);
        const roleName = normalizeRole(message.data.role);
        await requireRoomRoleAssignmentAccess({
            userId: context.user.id,
            roomId,
            surface: 'grantRoomPolicyMember'
        });
        await rejectPrivateRoom(roomId);
        const user = await requireActiveUser(userId);
        const role = await db().selectFrom('roles').select('id').where('name', '=', roleName).executeTakeFirstOrThrow();
        await replaceRoomRoleAssignment({
          expectedImpactDigest: null,
            actorUserId: context.user.id,
            userId,
            roomId,
            roleId: String(role.id),
            surface: 'grantRoomPolicyMember'
        });
        const data = assertRoomMemberDTO({
            roomId,
            userId,
            role: roleName.toLowerCase(),
            userDisplayName: resolveUserDisplayName({
                displayName: user.display_name,
                userName: user.user_name,
                userId
            })
        });
        await sendSocketMessage(socket, {
            event: 'roomPolicyMemberGranted',
            data,
            id: message.id
        });
        return data;
    }
}

export default GrantRoomPolicyMemberHandler;

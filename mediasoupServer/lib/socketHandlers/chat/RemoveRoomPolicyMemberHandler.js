import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { db } from '../../kyselyDb.js';
import { requireRoomRoleAssignmentAccess } from '../../conversationAccessService.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { removeRoomMember } from '../../roomRoleAssignmentService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertRoomPolicyMemberRemovedDTO } from './chatResponseValidation.js';

function normalizeRoomId(value) {
    const roomId = (value || '');
    if (!roomId) {
        throw new Error('removeRoomPolicyMember requires roomId');
    }
    return roomId;
}

function normalizeUserId(value) {
    const userId = (value || '');
    if (!userId) {
        throw new Error('removeRoomPolicyMember requires userId');
    }
    return userId;
}

function normalizeRoleName(value) {
    const role = String(value || '').trim().toLowerCase();
    if (!role) {
        throw new Error('removeRoomPolicyMember found room-scoped role without name');
    }
    return role;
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
    throw new Error(`removeRoomPolicyMember target user is missing required name: ${userId}`);
}

async function requireTargetUser(userId) {
    const user = await db()
        .selectFrom('user as u')
        .leftJoin('user_profiles as up', 'up.user_id', 'u.id')
        .select(['u.id as id', 'up.display_name as display_name', 'u.name as user_name', 'up.status as status'])
        .where('u.id', '=', userId)
        .executeTakeFirst();
    if (!user) {
        const error = new Error('Target user was not found');
        error.code = 'ROOM_ROLE_TARGET_NOT_FOUND';
        throw error;
    }
    return user;
}

async function rejectPrivateRoom(roomId) {
    const room = await db()
        .selectFrom('rooms')
        .select(['is_private'])
        .where('id', '=', roomId)
        .executeTakeFirst();
    if (room && (room.is_private === true || room.is_private === 1)) {
        throw new Error('removeRoomPolicyMember is not supported for private rooms');
    }
}

export class RemoveRoomPolicyMemberHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = true;
        this.handlerName = 'RemoveRoomPolicyMemberHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CHAT_WRITE;
    }

    getMetadata() {
        return {
            event: 'removeRoomPolicyMember',
            category: 'chat',
            description: 'Remove an account from a room',
            requiresAuth: true
        };
    }

    async validateMessage(message) {
        await super.validateMessage(message, {});
        const data = assertExactSocketData(message, 'removeRoomPolicyMember', ['roomId', 'userId']);
        normalizeRoomId(data.roomId);
        normalizeUserId(data.userId);
    }

    async execute(socket, message, context) {
        const roomId = normalizeRoomId(message.data.roomId);
        const userId = normalizeUserId(message.data.userId);
        await requireRoomRoleAssignmentAccess({
            userId: context.user.id,
            roomId,
            surface: 'removeRoomPolicyMember'
        });
        await rejectPrivateRoom(roomId);
        const user = await requireTargetUser(userId);
        const removal = await removeRoomMember({
            expectedImpactDigest: null,
            actorUserId: context.user.id,
            userId,
            roomId,
            surface: 'removeRoomPolicyMember'
        });
        const data = assertRoomPolicyMemberRemovedDTO({
            roomId,
            userId,
            role: removal.previousRoleName === null ? null : normalizeRoleName(removal.previousRoleName),
            userDisplayName: resolveUserDisplayName({
                displayName: user.display_name,
                userName: user.user_name,
                userId
            }),
            roomAccessRetained: removal.roomAccessRetained
        });
        await sendSocketMessage(socket, {
            event: 'roomPolicyMemberRemoved',
            data,
            id: message.id
        });
        return data;
    }
}

export default RemoveRoomPolicyMemberHandler;

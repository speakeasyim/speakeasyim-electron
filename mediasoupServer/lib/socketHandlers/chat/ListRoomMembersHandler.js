import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { db } from '../../kyselyDb.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertRoomMemberListDTO } from './chatResponseValidation.js';

const ROLE_PRIORITY = Object.freeze({
    admin: 4,
    moderator: 3,
    member: 2,
    guest: 1
});

function normalizeRoomId(value) {
    const roomId = (value || '');
    if (!roomId) {
        throw new Error('listRoomMembers requires roomId');
    }
    return roomId;
}

function normalizeRoleName(value) {
    const role = String(value || '').trim().toLowerCase();
    return role || 'member';
}

function chooseRole(left, right) {
    const leftRole = normalizeRoleName(left);
    const rightRole = normalizeRoleName(right);
    return (ROLE_PRIORITY[rightRole] || 0) > (ROLE_PRIORITY[leftRole] || 0)
        ? rightRole
        : leftRole;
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
    throw new Error(`listRoomMembers member is missing required name: ${userId}`);
}

async function listRoomMembers(roomId) {
    const rows = await db()
        .selectFrom('user_role_scopes as urs')
        .innerJoin('roles as r', 'r.id', 'urs.role_id')
        .innerJoin('user as u', 'u.id', 'urs.user_id')
        .leftJoin('user_profiles as up', 'up.user_id', 'u.id')
        .select([
            'urs.user_id as user_id',
            'r.name as role_name',
            'urs.room_id as room_id',
            'up.display_name as display_name',
            'u.name as user_name'
        ])
        .where((eb) => eb.or([
            eb('urs.room_id', 'is', null),
            eb('urs.room_id', '=', roomId)
        ]))
        .where(eb => eb.not(eb.exists(
            eb.selectFrom('room_member_removals as removal').select('removal.user_id')
                .whereRef('removal.user_id', '=', 'urs.user_id').where('removal.room_id', '=', roomId)
        )))
        .where('up.status', '=', 'ACTIVE')
        .execute();
    const byUserId = new Map();
    for (const row of rows) {
        const userId = (row.user_id || '');
        if (!userId) {
            continue;
        }
        const previous = byUserId.get(userId) || null;
        const role = previous
            ? chooseRole(previous.role, row.role_name)
            : normalizeRoleName(row.role_name);
        byUserId.set(userId, {
            roomId,
            userId,
            role,
            userDisplayName: resolveUserDisplayName({
                displayName: row.display_name,
                userName: row.user_name,
                userId
            })
        });
    }
    return Array.from(byUserId.values()).sort((left, right) => left.userId.localeCompare(right.userId));
}

export class ListRoomMembersHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.handlerName = 'ListRoomMembersHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_DIRECTORY_READ;
    }

    getMetadata() {
        return {
            event: 'listRoomMembers',
            category: 'chat',
            description: 'List active room RBAC members using canonical roomId',
            requiresAuth: true
        };
    }

    async validateMessage(message) {
        await super.validateMessage(message, {});
        const data = assertExactSocketData(message, 'listRoomMembers', ['roomId']);
        normalizeRoomId(data.roomId);
    }

    async execute(socket, message, context) {
        const roomId = normalizeRoomId(message.data.roomId);
        await requireRoomAccess({
            userId: context.user.id,
            roomId,
            action: 'view',
            surface: 'listRoomMembers'
        });
        const data = assertRoomMemberListDTO({
            roomId,
            members: await listRoomMembers(roomId)
        });
        await sendSocketMessage(socket, {
            event: 'roomMembersListed',
            data,
            id: message.id
        });
        return {
            roomId,
            count: data.members.length
        };
    }
}

export default ListRoomMembersHandler;

import { requireAuth } from '../../lib/authMiddleware.js';
import { db } from '../../lib/kyselyDb.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import { requireApiRoomAccess, requireApiRoomRoleAssignmentAccess, requireApiRoomRemovalAccess } from './shared/roomAccess.js';
import { assertExactHttpBody, assertExactHttpQuery } from './shared/httpValidation.js';
import { parseBetterAuthId, parseUuidId } from '../../../shared/idFamilyContract.mjs';
import { previewRoomAccessMutation } from '../../lib/roomAccessMutationService.js';
import { previewAccountDeletion } from '../../lib/accountDeletionService.js';

const PROPOSAL_FIELDS = Object.freeze({ globalRoles: ['userId', 'roleIds'], rolePermissions: ['roleId', 'permissionIds'],
    roomRemoval: ['userId', 'roomId'], roomPolicy: ['roomId', 'requiredRoleId'], roomRole: ['userId', 'roomId', 'roleId'], profile: ['userId', 'status'] });

function normalizeProposal(proposal) {
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal) || Object.keys(proposal).length !== 1) throw new TypeError('Provide exactly one proposal');
    const kind = Object.keys(proposal)[0];
    if (!Object.hasOwn(PROPOSAL_FIELDS, kind)) throw new TypeError('Unknown proposal');
    const value = assertExactHttpBody({ body: proposal[kind] }, 'Impact proposal', PROPOSAL_FIELDS[kind]);
    if (Object.hasOwn(value, 'userId')) parseBetterAuthId(value.userId, 'userId');
    for (const key of ['roleId', 'roomId', 'requiredRoleId']) {
        if (!Object.hasOwn(value, key)) continue;
        if (value[key] === null && (key === 'requiredRoleId' || (key === 'roleId' && kind === 'roomRole'))) continue;
        parseUuidId(value[key], key);
    }
    for (const key of ['roleIds', 'permissionIds']) {
        if (!Object.hasOwn(value, key)) continue;
        if (!Array.isArray(value[key])) throw new TypeError(`${key} must be an array`);
        value[key].forEach((id) => parseUuidId(id, key));
    }
    if (kind === 'profile' && !['ACTIVE', 'SUSPENDED'].includes(value.status)) throw new TypeError('status must be ACTIVE or SUSPENDED');
    return { kind, value };
}

export function buildAdminImpactRoutes({ requireAuthHandler = requireAuth } = {}) {
    return async function adminImpactRoutes(fastify) {
        const checker = createPermissionChecker({ cacheMode: 'shared' });
        fastify.post('/admin/access-impact', { preHandler: requireAuthHandler }, async (request, reply) => {
            try {
                assertExactHttpQuery(request, 'Access impact', []);
                const { proposal } = assertExactHttpBody(request, 'Access impact', ['proposal']);
                const { kind, value } = normalizeProposal(proposal);
                if (kind === 'roomPolicy') {
                    if (!await requireApiRoomAccess(reply, { userId: request.user.id, roomId: value.roomId, action: 'manage', surface: 'api.preview_room_policy' })) return;
                } else if (kind === 'roomRemoval') {
                    if (!await requireApiRoomRemovalAccess(reply, { actorUserId: request.user.id, targetUserId: value.userId, roomId: value.roomId, surface: 'api.preview_room_removal' })) return;
                } else if (kind === 'roomRole') {
                    if (!await requireApiRoomRoleAssignmentAccess(reply, { userId: request.user.id, roomId: value.roomId, surface: 'api.preview_room_role' })) return;
                } else if (!await checker.can(request.user.id, kind === 'profile' ? 'user.update' : 'role.assign')) {
                    return reply.code(403).send({ error: 'You do not have permission to change this access.' });
                }
                const userIds = kind === 'rolePermissions'
                    ? [...new Set((await db().selectFrom('user_role_scopes').select('user_id').where('role_id', '=', value.roleId).execute()).map((scope) => scope.user_id))]
                    : kind === 'roomPolicy' ? null : [value.userId];
                const roomIds = kind === 'roomPolicy' || kind === 'roomRole' || kind === 'roomRemoval' ? [value.roomId] : null;
                const preview = await previewRoomAccessMutation({ userIds, roomIds, proposal });
                return reply.send(preview);
            } catch (error) {
                if (error instanceof TypeError) return reply.code(400).send({ error: error.message });
                throw error;
            }
        });
        fastify.get('/admin/account-deletion-preview', { preHandler: requireAuthHandler }, async (request, reply) => {
            if (!await checker.can(request.user.id, 'user.delete')) return reply.code(403).send({ error: 'You do not have permission to delete accounts.' });
            try {
                const query = assertExactHttpQuery(request, 'Account deletion preview', ['userIds']);
                if (typeof query.userIds !== 'string' || !query.userIds) throw new TypeError('userIds is required');
                const userIds = [...new Set(query.userIds.split(','))];
                userIds.forEach((id) => parseBetterAuthId(id, 'userIds'));
                return reply.send(await previewAccountDeletion(userIds));
            } catch (error) {
                if (error instanceof TypeError) return reply.code(400).send({ error: error.message });
                throw error;
            }
        });
    };
}

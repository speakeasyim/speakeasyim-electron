import { httpIdValidation } from './shared/httpValidation.js';
import { arrayOfIds, parseBetterAuthId, parseUuidId } from '../../../shared/idFamilyContract.mjs';
// Roles and permissions management routes: role catalog CRUD with system-role
// protection, global and room-scoped user role assignment, and role permission
// grants guarded by MLS conversation-authority checks. Registered by the
// parent apiRoutes plugin with no prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker, clearUserPermissionCache, clearRolePermissionCache } from '../../lib/rbac.js';
import { logEvent } from '../../lib/auditDb.js';
import rolesDb from '../../lib/rolesDb.js';
import permissionsDb from '../../lib/permissionsDb.js';
import usersDb from '../../lib/usersDb.js';
import { assertExactHttpBody, assertExactHttpQuery } from './shared/httpValidation.js';
import { sendRoomMlsAccessMutationBlocked } from './shared/roomAccess.js';
import {
    assertGlobalAdminAuthoritySurvives,
    lockGlobalAdminInvariant
} from '../../lib/globalAdminInvariant.js';
import { runAuthorityWriteTransaction } from '../../lib/e2eeDelivery/transactionInfra.js';
import { requireExpectedImpactDigest, prepareRoomAccessMutationInTransaction, finishRoomAccessMutationInTransaction } from '../../lib/roomAccessMutationService.js';

const ROLE_PERMISSIONS_BODY_FIELDS = Object.freeze(['permissionIds', 'expectedImpactDigest']);
const GLOBAL_ROLE_ASSIGNMENT_BODY_FIELDS = Object.freeze(['role']);

async function refreshConversationProjectionsAfterRolePermissionChange() {
    clearRolePermissionCache();
}

export function buildRolesPermissionsRoutes({ requireAuthHandler = requireAuth } = {}) {
  return async function rolesPermissionsRoutes(fastify) {
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });

    // Get all available roles for role assignment and room policy management.
    fastify.get('/roles', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const permissionChecks = await Promise.all([
                permChecker.can(req.user.id, 'role.assign'),
                permChecker.can(req.user.id, 'room.create'),
                permChecker.can(req.user.id, 'room.update'),
                permChecker.can(req.user.id, 'room.invite'),
                permChecker.can(req.user.id, 'room.kick')
            ]);
            const allowed = permissionChecks.includes(true);
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const roles = await rolesDb.getAllRoles();
            // Get permissions for each role
            const rolesWithPermissions = await Promise.all(roles.map(async (role) => {
                const permissions = await rolesDb.getRolePermissions(role.id);
                return { ...role, permissions, isSystem: rolesDb.isSystemRole(role) };
            }));
            reply.send({ roles: rolesWithPermissions });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to list all roles');
            reply.code(500).send({ error: 'Failed to list roles' });
        }
    });

    // List roles for a user - requires role.assign permission (view)
    fastify.get('/users/:userId/roles', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { userId } = request.params;
        try {
            const roles = await usersDb.listRoles(userId);
            reply.send({ roles });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to list roles');
            reply.code(500).send({ error: 'Failed to list roles' });
        }
    });

    fastify.put('/users/:userId/roles', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId, 'body.roleIds': arrayOfIds(parseUuidId) }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { userId } = request.params;
        const roleIds = Array.isArray(request.body?.roleIds)
            ? request.body.roleIds.map((roleId) => (roleId)).filter(Boolean)
            : null;
        if (!roleIds) {
            reply.code(400).send({ error: 'roleIds must be an array' });
            return;
        }

        try {
            const body = assertExactHttpBody(request, 'Replace global roles', ['roleIds', 'expectedImpactDigest']);
            const expectedImpactDigest = requireExpectedImpactDigest(body.expectedImpactDigest);
            const uniqueRoleIds = Array.from(new Set(roleIds));
            const savedRoles = await usersDb.replaceGlobalUserRoles({ userId, roleIds: uniqueRoleIds, expectedImpactDigest });
            await logEvent({
                actorId: request.user.id,
                action: 'USER_ROLES_SAVE',
                targetType: 'user',
                targetId: userId,
                data: {
                    roleIds: uniqueRoleIds,
                    savedBy: request.user.id
                }
            });

            reply.send({ roles: savedRoles });
        } catch (err) {
            if (err.code === 'GLOBAL_ADMIN_AUTHORITY_REQUIRED' || err.code === 'ACCOUNT_DELETION_PENDING') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            if (err.code === 'USER_GLOBAL_ROLES_UNKNOWN_ROLE') {
                reply.code(400).send({ code: err.code, error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            request.log.error({ err: err }, 'Failed to save roles');
            reply.code(500).send({ error: 'Failed to save roles' });
        }
    });

    // Assign a role (global or room-scoped) to a user
    fastify.post('/users/:userId/roles', {
        preValidation: httpIdValidation({ 'params.userId': parseBetterAuthId, 'body.role': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { userId } = request.params;
        let role;
        try {
            assertExactHttpQuery(request, 'Assign global role', []);
            ({ role } = assertExactHttpBody(
                request,
                'Assign global role',
                GLOBAL_ROLE_ASSIGNMENT_BODY_FIELDS
            ));
        } catch (err) {
            reply.code(400).send({ error: err.message });
            return;
        }
        if (!role) {
            reply.code(400).send({ error: 'role UUID is required' });
            return;
        }
        try {
            const record = await usersDb.assignRole({ userId, roleId: role, roomId: null });
            if (!record) {
                reply.code(200).send({ message: 'Role already assigned' });
                // Clear permission cache for this user anyway
                clearUserPermissionCache(userId);
                return;
            }
            
            // Clear permission cache for this user
            clearUserPermissionCache(userId);

            // Audit: Role assignment
            await logEvent({
                actorId: request.user.id,
                action: 'ROLE_ASSIGN',
                targetType: 'user',
                targetId: userId,
                data: {
                    assignedRole: role,
                    roomId: null,
                    assignedBy: request.user.id
                }
            });

            reply.send({ assignment: record });
        } catch (err) {
            if (sendRoomMlsAccessMutationBlocked(reply, err)) return;
            if (err.code === 'ACCOUNT_DELETION_PENDING') {
                reply.code(409).send({ code: err.code, error: err.message });
            } else if (err.message === 'Role not found') {
                reply.code(404).send({ error: 'Role not found' });
            } else {
                request.log.error({ err: err }, 'Failed to assign role');
                reply.code(500).send({ error: 'Failed to assign role' });
            }
        }
    });

    // Create a new role
    fastify.post('/roles', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        let { name, description } = request.body;
        
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 64) {
            reply.code(400).send({ error: 'Role name is required' });
            return;
        }
        
        try {
            name = rolesDb.normalizeRoleName(name);
            if (rolesDb.isReservedRoleName(name)) {
                reply.code(409).send({ code: 'ROLE_NAME_RESERVED', error: 'System role names are reserved' });
                return;
            }
            // Check if role with this name already exists
            const existing = await rolesDb.getRoleByFoldedName(name);
            if (existing) {
                reply.code(409).send({ code: 'ROLE_NAME_EXISTS', error: 'Role with this name already exists' });
                return;
            }
            
            const role = await rolesDb.createRole(name, description);
            
            // Clear permission cache and rebuild projections since roles changed.
            await refreshConversationProjectionsAfterRolePermissionChange();
            
            // Log the creation
            await logEvent({
                actorId: request.user.id,
                action: 'ROLE_CREATE',
                targetType: 'role',
                targetId: role.id,
                data: {
                    roleName: name,
                    createdBy: request.user.id
                }
            });
            
            reply.send({ role });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to create role');
            reply.code(500).send({ error: 'Failed to create role' });
        }
    });
    
    // Update a role
    fastify.put('/roles/:roleId', {
        preValidation: httpIdValidation({ 'params.roleId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { roleId } = request.params;
        let { name, description } = request.body;
        
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 64) {
            reply.code(400).send({ error: 'Role name is required' });
            return;
        }
        
        try {
            // Check if this is a system role
            const existingRole = await rolesDb.getRoleById(roleId);
            if (!existingRole) {
                reply.code(404).send({ error: 'Role not found' });
                return;
            }
            
            // Prevent editing system roles
            if (rolesDb.isSystemRole(existingRole)) {
                reply.code(403).send({ error: 'System roles cannot be modified' });
                return;
            }
            
            name = rolesDb.normalizeRoleName(name);
            if (name !== existingRole.name) {
                if (rolesDb.isReservedRoleName(name)) {
                    reply.code(409).send({ code: 'ROLE_NAME_RESERVED', error: 'System role names are reserved' });
                    return;
                }
                const duplicate = await rolesDb.getRoleByFoldedName(name, { excludeRoleId: roleId });
                if (duplicate) {
                    reply.code(409).send({ code: 'ROLE_NAME_EXISTS', error: 'Another role with this name already exists' });
                    return;
                }
            }
            
            const role = await rolesDb.updateRole(roleId, name, description);
            if (!role) {
                reply.code(404).send({ error: 'Role not found' });
                return;
            }
            
            // Clear permission cache and rebuild projections since role changed.
            await refreshConversationProjectionsAfterRolePermissionChange();
            
            // Log the update
            await logEvent({
                actorId: request.user.id,
                action: 'ROLE_UPDATE',
                targetType: 'role',
                targetId: roleId,
                data: {
                    oldName: existingRole.name,
                    newName: name,
                    updatedBy: request.user.id
                }
            });
            
            reply.send({ role });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to update role');
            reply.code(500).send({ error: 'Failed to update role' });
        }
    });
    
    // Delete a role
    fastify.delete('/roles/:roleId', {
        preValidation: httpIdValidation({ 'params.roleId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { roleId } = request.params;
        
        try {
            // Check if this is a system role
            const existingRole = await rolesDb.getRoleById(roleId);
            if (!existingRole) {
                reply.code(404).send({ error: 'Role not found' });
                return;
            }
            
            // Prevent deleting system roles
            if (rolesDb.isSystemRole(existingRole)) {
                reply.code(403).send({ error: 'System roles cannot be deleted' });
                return;
            }

            const deleted = await rolesDb.deleteRole(roleId);
            if (!deleted) {
                reply.code(404).send({ error: 'Role not found' });
                return;
            }
            
            // Clear permission cache and rebuild projections since role deleted.
            await refreshConversationProjectionsAfterRolePermissionChange();
            
            // Log the deletion
            await logEvent({
                actorId: request.user.id,
                action: 'ROLE_DELETE',
                targetType: 'role',
                targetId: roleId,
                data: {
                    roleName: existingRole.name,
                    deletedBy: request.user.id
                }
            });
            
            reply.code(204).send();
        } catch (err) {
            if (err.code === 'ROLE_ASSIGNED_TO_USERS' || err.code === 'ROLE_REQUIRED_BY_ROOM_POLICY') {
                reply.code(409).send({ code: err.code, error: err.message, ...(err.rooms ? { rooms: err.rooms } : {}) });
                return;
            }
            if (err.code === 'GLOBAL_ADMIN_AUTHORITY_REQUIRED') {
                reply.code(409).send({ code: err.code, error: err.message });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            request.log.error({ err: err }, 'Failed to delete role');
            reply.code(500).send({ error: 'Failed to delete role' });
        }
    });

    // ---------------- Permission Management ----------------
    
    // Get all available permissions
    fastify.get('/permissions', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const permissions = await permissionsDb.getAllPermissions();
            reply.send({ permissions });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to list permissions');
            reply.code(500).send({ error: 'Failed to list permissions' });
        }
    });
    
    // Get permissions for a specific role
    fastify.get('/roles/:roleId/permissions', {
        preValidation: httpIdValidation({ 'params.roleId': parseUuidId }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        const { roleId } = request.params;
        
        try {
            const permissions = await rolesDb.getRolePermissions(roleId);
            reply.send({ permissions });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to get role permissions');
            reply.code(500).send({ error: 'Failed to get role permissions' });
        }
    });
    
    // Update permissions for a role
    fastify.put('/roles/:roleId/permissions', {
        preValidation: httpIdValidation({ 'params.roleId': parseUuidId, 'body.permissionIds': arrayOfIds(parseUuidId) }),
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'role.assign');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            assertExactHttpQuery(request, 'Update role permissions', []);
            const roleId = (request.params?.roleId || '');
            if (!roleId) {
                reply.code(400).send({ error: 'roleId is required' });
                return;
            }

            const rolePermissionBody = assertExactHttpBody(
                request,
                'Update role permissions',
                ROLE_PERMISSIONS_BODY_FIELDS
            );
            const { permissionIds, expectedImpactDigest } = rolePermissionBody;
            requireExpectedImpactDigest(expectedImpactDigest);
            if (!Array.isArray(permissionIds)) {
                reply.code(400).send({ error: 'permissionIds must be an array' });
                return;
            }
            const uniquePermissionIds = Array.from(new Set(permissionIds.map((permissionId) => {
                const normalizedPermissionId = (permissionId ?? '');
                if (!normalizedPermissionId) {
                    throw new TypeError('permissionIds must contain only non-empty strings');
                }
                return normalizedPermissionId;
            })));
            let effects = null;
            await runAuthorityWriteTransaction(async (trx) => {
                await lockGlobalAdminInvariant(trx);
                const transactionChecker = createPermissionChecker({ cacheMode: 'isolated', queryDb: trx });
                if (!await transactionChecker.can(request.user.id, 'role.assign', null)) {
                    const error = new Error('Forbidden');
                    error.code = 'ROLE_PERMISSION_ACTOR_FORBIDDEN';
                    throw error;
                }
                const existing = await trx.selectFrom('role_permissions').select('permission_id').where('role_id', '=', roleId).execute();
                const requested = new Set(uniquePermissionIds);
                const previous = new Set(existing.map((row) => String(row.permission_id)));

                const userIds = [...new Set((await trx.selectFrom('user_role_scopes').select('user_id').where('role_id', '=', roleId).execute()).map((scope) => scope.user_id))];
                effects = await prepareRoomAccessMutationInTransaction(trx, {
                    expectedImpactDigest, userIds, proposal: { rolePermissions: { roleId, permissionIds: uniquePermissionIds } }
                });
                if (previous.size === requested.size && [...previous].every((id) => requested.has(id))) return;
                // Remove all existing permissions for this role
                await trx
                    .deleteFrom('role_permissions')
                    .where('role_id', '=', roleId)
                    .execute();
                
                // Add new permissions
                if (uniquePermissionIds.length > 0) {
                    const values = uniquePermissionIds.map(permId => ({
                        role_id: roleId,
                        permission_id: permId
                    }));
                    
                    await trx
                        .insertInto('role_permissions')
                        .values(values)
                        .execute();
                }
                await assertGlobalAdminAuthoritySurvives({ trx });
                if (effects) await finishRoomAccessMutationInTransaction(trx, effects);
            });
            
            // Clear permission cache and rebuild projections since role permissions changed.
            await refreshConversationProjectionsAfterRolePermissionChange();
            
            // Log the update
            await logEvent({
                actorId: request.user.id,
                action: 'ROLE_PERMISSIONS_UPDATE',
                targetType: 'role',
                targetId: roleId,
                data: {
                    permissionCount: uniquePermissionIds.length,
                    updatedBy: request.user.id
                }
            });
            
            // Return updated permissions
            const permissions = await rolesDb.getRolePermissions(roleId);
            reply.send({ permissions });
            
        } catch (err) {
            if (err.code === 'ROLE_PERMISSION_ACTOR_FORBIDDEN') {
                reply.code(403).send({ error: 'Forbidden' });
                return;
            }
            if (err.code === 'GLOBAL_ADMIN_AUTHORITY_REQUIRED') {
                reply.code(409).send({
                    code: 'GLOBAL_ADMIN_AUTHORITY_REQUIRED',
                    error: 'Operation would remove the final active administrative authority'
                });
                return;
            }
            if (sendRoomMlsAccessMutationBlocked(reply, err)) {
                return;
            }
            if (err instanceof TypeError) {
                reply.code(400).send({ error: err.message });
                return;
            }
            // Include error message for easier debugging
            request.log.error({ err }, 'Failed to update role permissions');
            reply.code(500).send({ error: 'Failed to update role permissions' });
        }
    });
  };
}

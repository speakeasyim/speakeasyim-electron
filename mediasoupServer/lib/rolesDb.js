import { db, isPostgres } from './kyselyDb.js';
import { v4 as uuidv4 } from 'uuid';
import { sql } from 'kysely';
import {
    assertGlobalAdminAuthoritySurvives,
    lockGlobalAdminInvariant
} from './globalAdminInvariant.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';

export const SYSTEM_ROLE_NAMES = Object.freeze(['Admin', 'Moderator', 'Member', 'Guest']);

export function isSystemRole(role) {
    return SYSTEM_ROLE_NAMES.includes(role.name);
}

export function isReservedRoleName(name) {
    return SYSTEM_ROLE_NAMES.some((systemName) => systemName.toLowerCase() === name.toLowerCase());
}

export function normalizeRoleName(name) {
    if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 64) {
        throw new TypeError('Role name must be between 1 and 64 characters');
    }
    return name.trim();
}

export async function getRoleByFoldedName(name, { queryDb = db(), excludeRoleId = null } = {}) {
    let query = queryDb.selectFrom('roles').select(['id', 'name', 'description'])
        .where(sql`lower(name)`, '=', name.toLowerCase());
    if (excludeRoleId !== null) query = query.where('id', '!=', excludeRoleId);
    return await query.executeTakeFirst();
}

/**
 * Get all roles from the database
 * @returns {Promise<Array>} Array of role objects with id, name, and description
 */
async function getAllRoles() {
    const roles = await db()
        .selectFrom('roles')
        .select(['id', 'name', 'description'])
        .orderBy('name', 'asc')
        .execute();
    
    return roles;
}

/**
 * Get a role by ID
 * @param {string} roleId - The role ID
 * @returns {Promise<Object|null>} Role object or null if not found
 */
async function getRoleById(roleId) {
    const role = await db()
        .selectFrom('roles')
        .select(['id', 'name', 'description'])
        .where('id', '=', roleId)
        .executeTakeFirst();
    
    return role || null;
}

/**
 * Get a role by name
 * @param {string} roleName - The role name
 * @returns {Promise<Object|null>} Role object or null if not found
 */
async function getRoleByName(roleName) {
    const role = await db()
        .selectFrom('roles')
        .select(['id', 'name', 'description'])
        .where('name', '=', roleName)
        .executeTakeFirst();
    
    return role || null;
}

/**
 * Get permissions for a role
 * @param {string} roleId - The role ID
 * @returns {Promise<Array>} Array of permission objects
 */
async function getRolePermissions(roleId) {
    const permissions = await db()
        .selectFrom('permissions as p')
        .innerJoin('role_permissions as rp', 'p.id', 'rp.permission_id')
        .select(['p.id', 'p.name', 'p.description'])
        .where('rp.role_id', '=', roleId)
        .orderBy('p.name', 'asc')
        .execute();
    
    return permissions;
}

/**
 * Create a new role
 * @param {string} name - The role name
 * @param {string} description - The role description
 * @returns {Promise<Object>} The created role
 */
async function createRole(name, description) {
    name = normalizeRoleName(name);
    const id = uuidv4();
    
    const role = await db()
        .insertInto('roles')
        .values({
            id,
            name,
            description
        })
        .returning(['id', 'name', 'description'])
        .executeTakeFirst();
    
    return role;
}

/**
 * Update a role
 * @param {string} roleId - The role ID
 * @param {string} name - The new role name
 * @param {string} description - The new role description
 * @returns {Promise<Object|null>} The updated role or null if not found
 */
async function updateRole(roleId, name, description) {
    name = normalizeRoleName(name);
    const role = await db()
        .updateTable('roles')
        .set({
            name,
            description
        })
        .where('id', '=', roleId)
        .returning(['id', 'name', 'description'])
        .executeTakeFirst();
    
    return role || null;
}

async function deleteRole(roleId) {
    return await runAuthorityWriteTransaction(async (trx) => {
        await lockGlobalAdminInvariant(trx);
        let roleQuery = trx.selectFrom('roles').select('id').where('id', '=', roleId);
        if (isPostgres()) {
            roleQuery = roleQuery.forUpdate();
        }
        const role = await roleQuery.executeTakeFirst();
        if (!role) {
            return false;
        }
        const roomPolicies = await trx.selectFrom('rooms').select(['id', 'name', 'status'])
            .where('required_role_id', '=', roleId).orderBy('name').execute();
        if (roomPolicies.length > 0) {
            const error = new Error(`Cannot delete a role that rooms require: ${roomPolicies.map((room) => room.status === 'DISABLED' ? `${room.name} (deleted)` : room.name).join(', ')}`);
            error.code = 'ROLE_REQUIRED_BY_ROOM_POLICY';
            error.rooms = roomPolicies.map((room) => ({ roomId: room.id, name: room.name, status: room.status }));
            throw error;
        }
        const assignment = await trx
            .selectFrom('user_role_scopes')
            .select('id')
            .where('role_id', '=', roleId)
            .executeTakeFirst();
        if (assignment) {
            const error = new Error('Cannot delete role that is assigned to users');
            error.code = 'ROLE_ASSIGNED_TO_USERS';
            throw error;
        }
        const result = await trx
            .deleteFrom('roles')
            .where('id', '=', roleId)
            .executeTakeFirst();
        await assertGlobalAdminAuthoritySurvives({ trx });

        return result.numDeletedRows > 0;
    });
}

export default {
    isSystemRole,
    isReservedRoleName,
    normalizeRoleName,
    getRoleByFoldedName,
    getAllRoles,
    getRoleById,
    getRoleByName,
    getRolePermissions,
    createRole,
    updateRole,
    deleteRole
};

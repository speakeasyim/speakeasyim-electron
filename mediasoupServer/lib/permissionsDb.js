import { db } from './kyselyDb.js';

/**
 * Get all permissions from the database
 * @returns {Promise<Array>} Array of permission objects
 */
async function getAllPermissions() {
    const permissions = await db()
        .selectFrom('permissions')
        .select(['id', 'name', 'description'])
        .orderBy('name', 'asc')
        .execute();
    
    return permissions;
}

/**
 * Get a permission by ID
 * @param {string} permissionId - The permission ID
 * @returns {Promise<Object|null>} Permission object or null if not found
 */
async function getPermissionById(permissionId) {
    const permission = await db()
        .selectFrom('permissions')
        .select(['id', 'name', 'description'])
        .where('id', '=', permissionId)
        .executeTakeFirst();
    
    return permission || null;
}

/**
 * Get a permission by name
 * @param {string} permissionName - The permission name
 * @returns {Promise<Object|null>} Permission object or null if not found
 */
async function getPermissionByName(permissionName) {
    const permission = await db()
        .selectFrom('permissions')
        .select(['id', 'name', 'description'])
        .where('name', '=', permissionName)
        .executeTakeFirst();
    
    return permission || null;
}

export default {
    getAllPermissions,
    getPermissionById,
    getPermissionByName
};

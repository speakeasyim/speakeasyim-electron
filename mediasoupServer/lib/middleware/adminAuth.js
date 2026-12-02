/**
 * Shared admin authorization middleware.
 *
 * Admin access is granted exclusively through durable RBAC permission state.
 */

import { createPermissionChecker } from '../rbac.js';
const permChecker = createPermissionChecker({ cacheMode: 'shared' });
export function hasSessionAdminHint(requestUser) {
    void requestUser;
    return false;
}

/**
 * Admin access check.
 * Returns true only when RBAC grants `system.view_admin_panel`.
 */
export async function hasElevatedAdminAccess(userId, requestUser = null) {
    void requestUser;
    return await permChecker.can(userId, 'system.view_admin_panel');
}

/**
 * Fastify preHandler that gates a route behind admin access.
 * Use as: `preHandler: [requireAuth, requireAdminPanelAccess]`
 */
export async function requireAdminPanelAccess(req, rep) {
    const allowed = await hasElevatedAdminAccess(req.user.id, req.user);
    if (!allowed) {
        return rep.code(403).send({ error: 'Forbidden' });
    }
    return undefined;
}


export function canManageSettings(userId) {
    return permChecker.can(userId, 'system.manage_settings');
}

export async function requireSettingsManagementAccess(req, rep) {
    const allowed = await canManageSettings(req.user.id);
    if (!allowed) {
        return rep.code(403).send({ error: 'Forbidden' });
    }
    return undefined;
}

// Server overview routes: the admin dashboard summary and the public status
// endpoint. Registered by the parent apiRoutes plugin with no prefix
// (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import usersDb from '../../lib/usersDb.js';
import inviteDb from '../../lib/inviteDb.js';
import { db } from '../../lib/kyselyDb.js';
import { getMigrationSnapshotPruningStatus } from '../../lib/migrationSnapshot.js';
import { normalizeDate } from '../../lib/serverDateTime.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const SERVER_VERSION = require('../../package.json').version;

export const isInviteInactive = (invite, now) => {
    if (invite.expires_at && normalizeDate(invite.expires_at, 'invite.expiresAt') <= now) {
        return true;
    }
    if (invite.status === 'DEPLETED' || invite.status === 'REVOKED') {
        return true;
    }
    if (invite.status !== 'ACTIVE') {
        return true;
    }
    if (invite.usage_limit !== null && Number(invite.usage_count || 0) >= Number(invite.usage_limit)) {
        return true;
    }
    return false;
};

export function buildOverviewRoutes({ requireAuthHandler = requireAuth } = {}) {
  return async function overviewRoutes(fastify) {
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });

    fastify.get('/admin/summary', {
        preHandler: [requireAuthHandler, async (req, rep) => {
            const allowed = await permChecker.can(req.user.id, 'system.view_admin_panel');
            if (!allowed) {
                rep.code(403).send({ error: 'Forbidden' });
            }
        }]
    }, async (request, reply) => {
        try {
            const [userPage, roomCountRow, activeInviteRows] = await Promise.all([
                usersDb.getUsersPage({ limit: 1, offset: 0 }),
                db()
                    .selectFrom('rooms')
                    .select((eb) => eb.fn.count('id').as('count'))
                    .where('status', '=', 'ENABLED')
                    .executeTakeFirst(),
                inviteDb.listInvites()
            ]);

            const now = new Date();
            const activeInvites = activeInviteRows.filter((invite) => !isInviteInactive(invite, now));
            const pendingUsers = Number(userPage.statusCounts.PENDING_EMAIL_VERIFICATION || 0)
                + Number(userPage.statusCounts.PENDING_MANUAL_APPROVAL || 0);
            reply.send({
                users: {
                    total: userPage.total,
                    pending: pendingUsers,
                    statusCounts: userPage.statusCounts
                },
                rooms: {
                    total: Number(roomCountRow?.count || 0)
                },
                invites: {
                    active: activeInvites.length
                },
                migrationSnapshotPruning: await getMigrationSnapshotPruningStatus()
            });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to load admin summary');
            reply.code(500).send({ error: 'Failed to load admin summary' });
        }
    });

    // Public API endpoint - no auth required
    fastify.get('/status', async (request, reply) => {
        return {
            status: 'online',
            version: SERVER_VERSION,
            timestamp: new Date().toISOString()
        };
    });
  };
}

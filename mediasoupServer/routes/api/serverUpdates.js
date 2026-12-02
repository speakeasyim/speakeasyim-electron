import { requireAuth } from '../../lib/authMiddleware.js';
import { canManageSettings, requireAdminPanelAccess, requireSettingsManagementAccess } from '../../lib/middleware/adminAuth.js';
import { logEvent } from '../../lib/auditDb.js';
import { createServerUpdateService } from '../../lib/selfHosted/serverUpdateService.js';
import { UpdateError } from '../../../shared/selfHostUpdateContract.mjs';

export function buildServerUpdateRoutes({ service = createServerUpdateService(), authenticate = requireAuth } = {}) {
  return async function serverUpdates(fastify) {
    const read = [authenticate, requireAdminPanelAccess];
    const write = [...read, requireSettingsManagementAccess];
    fastify.addHook('onReady', async () => service.start(error => fastify.log.error({ err: error }, 'Server update check failed')));
    fastify.addHook('onClose', async () => service.close());
    fastify.get('/admin/server-updates/status', { preHandler: read }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { ...service.getStatus(), canManage: await canManageSettings(request.user.id) };
    });
    for (const action of ['check', 'stage']) {
      let nextAllowed = 0;
      fastify.post('/admin/server-updates/' + action, { preHandler: write }, async (request, reply) => {
        const now = Date.now();
        if (now < nextAllowed) return reply.code(429).header('Retry-After', Math.ceil((nextAllowed - now) / 1000)).send({ error: 'Please wait before retrying.' });
        nextAllowed = now + 10_000;
        let outcome;
        try {
          if (action === 'check') outcome = await service.checkNow();
          else {
            const current = service.getStatus();
            if (current.status !== 'update-available' || !current.canStage) throw new UpdateError('unavailable', 'No verified update is ready for staging.');
            outcome = await service.stage(current.latestVersion);
          }
          return { ...outcome, canManage: true };
        } catch (error) {
          if (!(error instanceof UpdateError)) {
            request.log.error({ err: error }, 'Server update action failed');
            return reply.code(500).send({ error: 'Update operation failed. Check server logs and retry.' });
          }
          outcome = { status: error.status };
          return reply.code(409).send({ error: error.message });
        } finally {
          await logEvent({ actorId: request.user.id, action: action === 'check' ? 'SERVER_UPDATE_CHECK' : 'SERVER_UPDATE_STAGE',
            targetType: 'server_update', targetId: null, data: { status: outcome?.status ?? 'failed' } });
        }
      });
    }
  };
}

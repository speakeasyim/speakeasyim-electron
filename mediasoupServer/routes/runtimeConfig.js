import { requireAuth } from '../lib/authMiddleware.js';
import { requireAdminPanelAccess, requireSettingsManagementAccess } from '../lib/middleware/adminAuth.js';
import { logEvent } from '../lib/auditDb.js';
import {
  applyInactiveRuntimeConfigValues,
  RuntimeConfigEnvOverrideError,
  RuntimeConfigValidationError,
  getRuntimeConfigSnapshot,
  updateRuntimeConfigValues
} from '../lib/runtimeConfig.js';

export function buildRuntimeConfigRoutes({
  requireAuthHandler = requireAuth,
  requireAdminPanelAccessHandler = requireAdminPanelAccess,
  requireSettingsManagementAccessHandler = requireSettingsManagementAccess,
  getRuntimeConfigSnapshotHandler = getRuntimeConfigSnapshot,
  updateRuntimeConfigValuesHandler = updateRuntimeConfigValues,
  applyInactiveRuntimeConfigValuesHandler = applyInactiveRuntimeConfigValues,
  logEventHandler = logEvent
} = {}) {
  return async function runtimeConfigRoutes(fastify) {
    const requireSettingsAccess = async (req, rep) => {
      if (!req.user) {
        return rep.code(401).send({ error: 'Not authenticated' });
      }
      return requireAdminPanelAccessHandler(req, rep);
    };

    fastify.get('/runtime-config', {
      preHandler: [requireAuthHandler, requireSettingsAccess]
    }, async (request, reply) => {
      try {
        const snapshot = await getRuntimeConfigSnapshotHandler();
        reply.send({
          selfHostTls: snapshot.selfHostTls,
          settings: snapshot.settings,
          envClassification: snapshot.envClassification
        });
      } catch (error) {
        request.log.error({ err: error }, 'Failed to fetch runtime config snapshot');
        reply.code(500).send({ error: 'Failed to fetch runtime config snapshot' });
      }
    });

    fastify.post('/runtime-config/apply', {
      preHandler: [requireAuthHandler, requireSettingsManagementAccessHandler]
    }, async (request, reply) => {
      const keys = request.body?.keys;
      if (!Array.isArray(keys) || keys.length === 0) {
        return reply.code(400).send({ code: 'VALIDATION_ERROR', error: 'keys must be a nonempty array' });
      }
      try {
        const result = await applyInactiveRuntimeConfigValuesHandler(keys, { actorId: request.user.id });
        if (result.outcome === 'refused') {
          return reply.code(409).send({ code: 'RUNTIME_CONFIG_APPLY_REFUSED', reason: result.reason, keys: result.keys });
        }
        if (result.outcome !== 'applied') {
          throw new Error(`Unexpected runtime config Apply outcome: ${result.outcome}`);
        }
        await logEventHandler({
          actorId: request.user.id,
          action: 'RUNTIME_CONFIG_APPLY',
          targetType: 'runtime_config',
          targetId: result.changedKeys.join(','),
          data: { changedKeys: result.changedKeys, applySummary: result.applySummary }
        });
        return reply.send({ success: true, changedKeys: result.changedKeys, applySummary: result.applySummary, settings: result.snapshot.settings });
      } catch (error) {
        if (error instanceof RuntimeConfigValidationError) {
          return reply.code(400).send({ code: 'VALIDATION_ERROR', error: 'Runtime config validation failed', details: error.errors });
        }
        request.log.error({ err: error }, 'Failed to apply runtime config');
        return reply.code(500).send({ error: 'Failed to apply runtime config' });
      }
    });

    fastify.put('/runtime-config', {
      preHandler: [requireAuthHandler, requireSettingsManagementAccessHandler]
    }, async (request, reply) => {
      const updates = request.body?.updates;
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        reply.code(400).send({
          code: 'VALIDATION_ERROR',
          error: 'updates must be an object'
        });
        return;
      }

      if (Object.keys(updates).length === 0) {
        reply.code(400).send({
          code: 'VALIDATION_ERROR',
          error: 'updates cannot be empty'
        });
        return;
      }

      try {
        const result = await updateRuntimeConfigValuesHandler(updates, { actorId: request.user.id });
        await logEventHandler({
          actorId: request.user.id,
          action: 'RUNTIME_CONFIG_UPDATE',
          targetType: 'runtime_config',
          targetId: result.changedKeys.join(','),
          data: {
            changedKeys: result.changedKeys,
            applySummary: result.applySummary
          }
        });

        reply.send({
          success: true,
          changedKeys: result.changedKeys,
          applySummary: result.applySummary,
          settings: result.snapshot.settings
        });
      } catch (error) {
        if (error instanceof RuntimeConfigValidationError) {
          reply.code(400).send({
            code: 'VALIDATION_ERROR',
            error: 'Runtime config validation failed',
            details: error.errors
          });
          return;
        }

        if (error instanceof RuntimeConfigEnvOverrideError) {
          reply.code(409).send({
            code: error.code,
            error: error.message,
            key: error.key,
            envKey: error.envKey
          });
          return;
        }

        request.log.error({ err: error }, 'Failed to update runtime config');
        reply.code(500).send({ error: 'Failed to update runtime config' });
      }
    });
  };
}

export default buildRuntimeConfigRoutes();

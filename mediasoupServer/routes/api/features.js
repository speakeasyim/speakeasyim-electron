// App feature management routes: list and toggle app features (admin-panel
// gated); toggling social login rebuilds the auth stack. Registered by the
// parent apiRoutes plugin with no prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { requireAdminPanelAccess, requireSettingsManagementAccess } from '../../lib/middleware/adminAuth.js';
import { setAppFeature, getAllFeatures, isKnownAppFeatureName } from '../../lib/appFeatures.js';
import { getRuntimeConfigSchema } from '../../lib/runtimeConfig.js';
import { rebuildAuth } from '../../auth.js';
import auditDb from '../../lib/auditDb.js';

export function buildFeaturesRoutes({
  requireAuthHandler = requireAuth,
  requireReadAccessHandler = requireAdminPanelAccess,
  requireMutationAccessHandler = requireSettingsManagementAccess,
  getAllFeaturesHandler = getAllFeatures,
  setAppFeatureHandler = setAppFeature,
  isKnownAppFeatureNameHandler = isKnownAppFeatureName,
  getRuntimeConfigSchemaHandler = getRuntimeConfigSchema,
  rebuildAuthHandler = rebuildAuth,
  logEventHandler = auditDb.logEvent
} = {}) {
  return async function featuresRoutes(fastify) {
    const runtimeOwnedFeatures = new Map(
      Object.entries(getRuntimeConfigSchemaHandler())
        .filter(([, definition]) => definition.storage === 'app_features')
        .map(([key, definition]) => [definition.appFeatureName, key])
    );

    // Get all app features
    fastify.get('/features', {
        preHandler: [requireAuthHandler, requireReadAccessHandler]
    }, async (request, reply) => {
        try {
            const features = await getAllFeaturesHandler();
            reply.send({ features: Object.fromEntries(
              Object.entries(features).filter(([name]) => !runtimeOwnedFeatures.has(name))
            ) });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to fetch app features');
            reply.code(500).send({ error: 'Failed to fetch app features' });
        }
    });

    // Update app feature
    fastify.put('/features/:featureName', {
        preHandler: [requireAuthHandler, requireMutationAccessHandler]
    }, async (request, reply) => {
        const { featureName } = request.params;
        const { enabled } = request.body;

        if (typeof enabled !== 'boolean') {
            reply.code(400).send({ error: 'enabled must be a boolean' });
            return;
        }

        if (runtimeOwnedFeatures.has(featureName)) {
            reply.code(409).send({
              code: 'RUNTIME_CONFIG_OWNED_FEATURE',
              error: 'Feature must be updated through runtime config',
              runtimeConfigKey: runtimeOwnedFeatures.get(featureName)
            });
            return;
        }

        if (!isKnownAppFeatureNameHandler(featureName)) {
            reply.code(404).send({ code: 'UNKNOWN_APP_FEATURE', error: 'Unknown app feature' });
            return;
        }

        try {
            const success = await setAppFeatureHandler(featureName, enabled);

            if (!success) {
                reply.code(500).send({ error: 'Failed to update feature' });
                return;
            }

            if (featureName === 'features.socialLogin') {
                await rebuildAuthHandler();
            }

            // Log the change
            await logEventHandler({
                actorId: request.user.id,
                action: 'FEATURE_TOGGLE',
                targetType: 'app_features',
                targetId: featureName,
                data: { feature: featureName, enabled }
            });

            reply.send({ success: true, feature: featureName, enabled });
        } catch (err) {
            request.log.error({ err: err }, 'Failed to update app feature');
            reply.code(500).send({ error: 'Failed to update app feature' });
        }
    });
  };
}

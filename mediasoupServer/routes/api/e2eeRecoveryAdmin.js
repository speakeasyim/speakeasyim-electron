import { httpIdValidation } from './shared/httpValidation.js';
import { nullableId, parseUuidId } from '../../../shared/idFamilyContract.mjs';
// E2EE recovery admin routes: recovery admin state, policy updates, and
// provider key rotation. Registered by the parent apiRoutes plugin with no
// prefix (inherits /api).
import { requireAuth } from '../../lib/authMiddleware.js';
import { createPermissionChecker } from '../../lib/rbac.js';
import { hasElevatedAdminAccess } from '../../lib/middleware/adminAuth.js';
import { logEvent } from '../../lib/auditDb.js';
import { memoizedImport } from './shared/memoizedImport.js';

const loadRecoveryAdministration = memoizedImport(() => import('../../lib/e2eeRecovery/administration.js'));

export function buildE2eeRecoveryAdminRoutes({ requireAuthHandler = requireAuth } = {}) {
  return async function e2eeRecoveryAdminRoutes(fastify) {
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });

    // Reading recovery admin state is part of the admin panel, so either the
    // recovery-specific grant or general admin-panel access is enough.
    const requireRecoveryAdminAccess = async (req, rep) => {
        const [canRecoveryAdmin, canViewAdminPanel] = await Promise.all([
            permChecker.can(req.user.id, 'e2ee.recovery.admin'),
            hasElevatedAdminAccess(req.user.id, req.user)
        ]);
        if (!canRecoveryAdmin && !canViewAdminPanel) {
            return rep.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
    };

    const requireRecoveryAdminMutationAccess = async (req, rep) => {
        const allowed = await permChecker.can(req.user.id, 'e2ee.recovery.admin');
        if (!allowed) {
            return rep.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
    };

    fastify.get('/e2ee/recovery/admin', {
        preHandler: [requireAuthHandler, requireRecoveryAdminAccess]
    }, async (request, reply) => {
        try {
            const admin = await loadRecoveryAdministration();
            return await admin.getRecoveryAdminState();
        } catch (error) {
            request.log.error({ err: error }, 'Failed to fetch E2EE recovery admin state');
            reply.code(500).send({ error: 'Failed to fetch recovery admin state' });
            return undefined;
        }
    });

    fastify.put('/e2ee/recovery/admin/policy', {
        preValidation: httpIdValidation({ 'body.defaultProviderId': nullableId(parseUuidId) }),
        preHandler: [requireAuthHandler, requireRecoveryAdminMutationAccess]
    }, async (request, reply) => {
        try {
            const admin = await loadRecoveryAdministration();
            const state = await admin.updateRecoveryAdminPolicy({ data: request.body || {} });
            await logEvent({
                actorId: request.user.id,
                action: 'E2EE_RECOVERY_POLICY_UPDATE',
                targetType: 'e2ee_recovery_policy',
                targetId: state.serverProfileId,
                data: {
                    defaultMode: state.policy.defaultMode,
                    allowedModes: state.allowedModes
                }
            });
            return state;
        } catch (error) {
            request.log.error({ err: error }, 'Failed to update E2EE recovery policy');
            reply.code(400).send({ error: error.message || 'Failed to update recovery policy' });
            return undefined;
        }
    });

    fastify.post('/e2ee/recovery/admin/providers/:providerId/enroll-key', {
        preValidation: httpIdValidation({ 'params.providerId': parseUuidId }),
        preHandler: [requireAuthHandler, requireRecoveryAdminMutationAccess]
    }, async (request, reply) => {
        try {
            const admin = await loadRecoveryAdministration();
            const result = await admin.enrollRecoveryProviderIdentityKey({
                providerId: String(request.params.providerId || ''),
                identityPublicKey: String(request.body?.identityPublicKey || '')
            });
            await logEvent({
                actorId: request.user.id,
                action: 'E2EE_RECOVERY_PROVIDER_KEY_ENROLL',
                targetType: 'e2ee_recovery_provider',
                targetId: result.provider.providerId,
                data: {
                    keyFingerprint: result.provider.keyFingerprint
                }
            });
            return result;
        } catch (error) {
            request.log.error({ err: error }, 'Failed to enroll E2EE recovery provider key');
            reply.code(400).send({ error: error.message || 'Failed to enroll recovery provider key' });
            return undefined;
        }
    });
  };
}

import { getAppFeature } from '../lib/appFeatures.js';
import { RATE_LIMIT_POLICY_IDS } from '../lib/rateLimitPolicies.js';
import { createHttpRateLimitPreHandler } from '../lib/rateLimitService.js';
import { assertExactRegistrationPolicyDTO } from '../../shared/registrationPolicyContract.mjs';

export function buildRegistrationPolicyRoutes({
    isInviteCodeRequired = async () => getAppFeature('require_invite_code'),
    rateLimitPreHandler = createHttpRateLimitPreHandler(RATE_LIMIT_POLICY_IDS.HTTP_AUTH_FLOWS)
} = {}) {
    return async function registrationPolicyRoutes(fastify) {
        fastify.get('/registration-policy', {
            preHandler: rateLimitPreHandler
        }, async (request, reply) => {
            reply.header('Cache-Control', 'no-store');
            const inviteCodeRequired = await isInviteCodeRequired();
            return assertExactRegistrationPolicyDTO({
                inviteCodeRequired: inviteCodeRequired === true
            });
        });
    };
}

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { resolveCurrentScreenSharePolicy } from './resolveScreenSharePolicy.js';

/**
 * Handler for getScreenSharePolicy WebSocket message.
 *
 * Returns the server-authoritative screen-share bitrate cap policy. The client
 * fetches this at every share start and clamps its encoder configuration to
 * the returned cap before capture begins. Mid-session cap changes apply at the
 * next share start; an in-flight share is never reconfigured.
 */
export class GetScreenSharePolicyHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'GetScreenSharePolicyHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.auditLog = false;
        this.requiredPermissions = [];
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        if (message.data !== undefined && (message.data === null || typeof message.data !== 'object' || Array.isArray(message.data))) {
            throw new Error('getScreenSharePolicy data must be an object when provided');
        }
    }

    async execute(socket, message, context) {
        const policy = await resolveCurrentScreenSharePolicy();

        await this.sendSuccess(socket, {
            event: 'returnScreenSharePolicy',
            data: policy,
            id: message.id
        });

        return {
            enabled: policy.enabled,
            effectiveCapBitrateBps: policy.effectiveCapBitrateBps
        };
    }

    async logAction(socket, message, context, result) {
        return;
    }
}

export default GetScreenSharePolicyHandler;

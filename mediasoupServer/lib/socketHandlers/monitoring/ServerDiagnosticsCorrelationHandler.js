import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { getCorrelationSnapshot } from '../../serverDiagnostics.js';

export class ServerDiagnosticsCorrelationHandler extends BaseHandler {
    constructor() {
        super();

        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL;
        this.requireAuth = true;
        this.requiredPermissions = ['system.view_admin_panel'];
        this.auditLog = true;

        this.metadata = {
            description: 'Request the high-resolution worker correlation sample buffer',
            version: '1.0.0',
            category: 'monitoring'
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        if (message.data && typeof message.data !== 'object') {
            throw new Error('Invalid request data');
        }
    }

    async execute(socket, message, context) {
        const snapshot = getCorrelationSnapshot();

        await this.sendSuccess(socket, {
            event: 'serverDiagnosticsCorrelation',
            data: snapshot,
            id: message.id
        });

        return {
            success: true,
            sampleCount: snapshot.sampleCount
        };
    }
}

export default ServerDiagnosticsCorrelationHandler;

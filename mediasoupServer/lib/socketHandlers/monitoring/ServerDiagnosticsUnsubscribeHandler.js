/**
 * Handler for unsubscribing from authenticated server diagnostics snapshots.
 */

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import {
    removeServerDiagnosticsSubscriber,
    requireServerDiagnosticsSubscriberSocketId
} from './ServerDiagnosticsSubscribeHandler.js';

export class ServerDiagnosticsUnsubscribeHandler extends BaseHandler {
    constructor() {
        super();

        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL;
        this.requireAuth = true;
        this.requiredPermissions = ['system.view_admin_panel'];
        this.auditLog = false;
        this.metadata = {
            description: 'Unsubscribe from authenticated server diagnostics snapshots',
            version: '1.0.0',
            category: 'monitoring'
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        if (!message.data || typeof message.data !== 'object' || Array.isArray(message.data) || Object.keys(message.data).length !== 0) {
            throw new Error('serverDiagnosticsUnsubscribe data must be an empty object');
        }
    }

    async execute(socket, message, context) {
        const socketId = requireServerDiagnosticsSubscriberSocketId(socket);

        removeServerDiagnosticsSubscriber(socketId);

        await this.sendSuccess(socket, {
            event: 'serverDiagnosticsUnsubscribed',
            data: { subscribed: false },
            id: message.id
        });

        return { success: true };
    }
}

export default ServerDiagnosticsUnsubscribeHandler;

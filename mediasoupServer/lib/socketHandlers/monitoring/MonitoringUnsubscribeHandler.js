/**
 * Handler for unsubscribing from real-time monitoring stats
 */

import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import {
    removeMonitoringSubscriber,
    requireMonitoringSubscriberSocketId
} from './MonitoringSubscribeHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';

const logger = new Logger('MonitoringUnsubscribeHandler');

export class MonitoringUnsubscribeHandler extends BaseHandler {
    constructor() {
        super();

        // Require authentication
        this.requireAuth = true;

        // Same permission as subscribe
        this.requiredPermissions = ['system.view_admin_panel'];

        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL;

        // Don't audit log unsubscribe
        this.auditLog = false;

        this.metadata = {
            description: 'Unsubscribe from real-time monitoring stats',
            version: '1.0.0',
            category: 'monitoring',
            rateLimitPolicyId: this.rateLimitPolicyId
        };
    }

    async execute(socket, message, context) {
        const socketId = requireMonitoringSubscriberSocketId(socket);

        removeMonitoringSubscriber(socketId);
        logger.info(`Socket ${socketId} unsubscribed from monitoring stats`);

        await this.sendSuccess(socket, {
            event: 'monitoringUnsubscribed',
            data: { subscribed: false },
            id: message.id
        });

        return { success: true };
    }
}

export default MonitoringUnsubscribeHandler;

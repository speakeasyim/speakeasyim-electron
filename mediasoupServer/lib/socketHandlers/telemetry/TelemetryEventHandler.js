/**
 * Handler for individual telemetry events
 */

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import * as telemetryDb from '../../telemetryDb.js';
import { normalizeTelemetryEventDTO } from '../../../../shared/telemetryDtoContract.mjs';

export class TelemetryEventHandler extends BaseHandler {
  constructor() {
    super();
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_TELEMETRY_WRITE;
    this.requireAuth = true;
    this.requiredPermissions = [];
    this.auditLog = false;

    this.metadata = {
      description: 'Record a telemetry event',
      version: '1.0.0',
      category: 'telemetry'
    };
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    normalizeTelemetryEventDTO(message.data);
  }

  async execute(socket, message, context) {
    const data = normalizeTelemetryEventDTO(message.data);
    const authority = telemetryDb.requireActiveTelemetrySession(socket, {
      sessionId: data.sessionId,
      userId: context.user.id
    });
    try {
      const state = await telemetryDb.settleTelemetrySessionLifecycle({ authority });
      if (state !== 'active') {
        throw telemetryDb.telemetrySessionExpiredError();
      }
      await telemetryDb.recordEvent({ authority, data });
    } catch (error) {
      if (error?.code === 'TELEMETRY_SESSION_EXPIRED' || error?.code === 'TELEMETRY_SESSION_NOT_ACTIVE') {
        delete socket.activeTelemetrySession;
      }
      if (error?.code === 'TELEMETRY_SESSION_NOT_ACTIVE') {
        throw telemetryDb.telemetrySessionExpiredError(error);
      }
      throw error;
    }
  }
}

export default TelemetryEventHandler;

/**
 * Handler for ending a telemetry session when screen sharing stops
 */

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import * as telemetryDb from '../../telemetryDb.js';
import { normalizeTelemetrySessionEndDTO } from '../../../../shared/telemetryDtoContract.mjs';

const logger = new Logger();

export class TelemetrySessionEndHandler extends BaseHandler {
  constructor() {
    super();

    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_TELEMETRY_WRITE;
    this.requireAuth = true;
    this.requiredPermissions = [];
    this.auditLog = false;

    this.metadata = {
      description: 'End a telemetry session when screen sharing stops',
      version: '1.0.0',
      category: 'telemetry'
    };
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);

    normalizeTelemetrySessionEndDTO(message.data);
  }

  async execute(socket, message, context) {
    const data = normalizeTelemetrySessionEndDTO(message.data);
    const authority = telemetryDb.requireActiveTelemetrySession(socket, {
      sessionId: data.sessionId,
      userId: context.user.id
    });
    try {
      const state = await telemetryDb.settleTelemetrySessionLifecycle({ authority });
      const result = state === 'active'
        ? await telemetryDb.endSession({ authority, status: data.status })
        : { status: state };
      delete socket.activeTelemetrySession;
      logger.debug('Telemetry session ended', { sessionId: data.sessionId, status: result.status });
    } catch (error) {
      if (error?.code === 'TELEMETRY_SESSION_NOT_ACTIVE') {
        delete socket.activeTelemetrySession;
        throw telemetryDb.telemetrySessionExpiredError(error);
      }
      throw error;
    }
  }
}

export default TelemetrySessionEndHandler;

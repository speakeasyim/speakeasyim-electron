/**
 * Handler for starting a telemetry session when screen sharing begins
 */

import { BaseHandler } from '../base/BaseHandler.js';
import Logger from '../../Logger.js';
import * as telemetryDb from '../../telemetryDb.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { normalizeTelemetrySessionStartDTO } from '../../../../shared/telemetryDtoContract.mjs';
import { allRooms, isConversationCallRoomKey } from '../../mediasoup/roomManager.js';

const logger = new Logger();

function resolveTelemetryRoomId(socket) {
  const roomId = (socket.roomId || '');
  if (!roomId) {
    return null;
  }
  const room = allRooms.get(roomId);
  if (room) {
    return room._isCallRoom === true ? room._conversationRoomId : roomId;
  }
  return isConversationCallRoomKey(roomId) ? null : roomId;
}
export class TelemetrySessionStartHandler extends BaseHandler {
  constructor() {
    super();

    // Authentication required
    this.requireAuth = true;

    // No special permissions needed - users can report their own telemetry
    this.requiredPermissions = [];

    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_TELEMETRY_WRITE;

    // Don't audit log every telemetry message (too noisy)
    this.auditLog = false;

    this.metadata = {
      description: 'Start a telemetry session for screen share monitoring',
      version: '1.0.0',
      category: 'telemetry',
      rateLimitPolicyId: this.rateLimitPolicyId
    };
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);

    normalizeTelemetrySessionStartDTO(message.data);
  }

  async execute(socket, message, context) {
    const data = normalizeTelemetrySessionStartDTO(message.data);
    if (socket.activeTelemetrySession) {
      const error = new Error('telemetry socket already owns an active session');
      error.code = 'TELEMETRY_SESSION_ALREADY_ACTIVE';
      throw error;
    }
    const userId = (context.user?.id || '');
    const peerId = (socket.peerId || '');
    if (!userId || !peerId) {
      const error = new Error('telemetry session requires authenticated user and peer authority');
      error.code = 'TELEMETRY_AUTHORITY_INVALID';
      throw error;
    }
    const authority = Object.freeze({ sessionId: data.sessionId, userId, peerId });
    await telemetryDb.createSession({
      authority,
      data: {
        roomId: resolveTelemetryRoomId(socket),
        clientVersion: data.clientVersion || null,
        osPlatform: data.osPlatform || null,
        captureResolution: data.captureResolution || null,
        captureFps: data.captureFps ?? null,
        encoderType: data.encoderType || null
      }
    });
    socket.activeTelemetrySession = authority;
    logger.debug('Telemetry session created', { sessionId: data.sessionId });
  }
}

export default TelemetrySessionStartHandler;

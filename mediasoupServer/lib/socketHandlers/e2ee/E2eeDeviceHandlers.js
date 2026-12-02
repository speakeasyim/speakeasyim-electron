import { BaseHandler } from '../base/BaseHandler.js';
import { sendError } from '../../socketMessageUtils.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { createAccountReauthToken } from '../../e2eeAccountReauthDb.js';
import {
  abandonIdentityReplacement,
  beginIdentityReplacement,
  completeIdentityReplacement
} from '../../e2eeIdentityReplacementDb.js';
import {
  approveLinkRequest,
  createLinkRequest,
  getDeviceState,
  getDeviceLinkDecision,
  registerFirstDevice,
  rejectLinkRequest
} from '../../e2eeDeviceLifecycleDb.js';
import {
  broadcastE2eeEventToUser,
  broadcastE2eeRoomEventToDevice,
  rememberE2eeSocketDevice
} from '../../e2eeSocketEvents.js';
import {
  listActiveRoomMlsMemberDevicesForRooms
} from '../../e2eeDelivery/mlsLifecycleKernel.js';
import Logger from '../../Logger.js';
import { clientSocketErrorMessage, logSocketHandlerError } from '../base/expectedErrors.js';

const logger = new Logger('E2eeDeviceHandlers');

function assertExactData(message, fields, label) {
  const data = message?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${label} data is required`);
  }

  const expected = [...fields].sort();
  const actual = Object.keys(data).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} data shape is invalid`);
  }

  return data;
}

function requireString(value, fieldName) {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} is required`);
  }
  const normalized = value;
  if (!normalized) {
    throw new Error(`${fieldName} is required`);
  }
  return normalized;
}

function requirePlainObject(value, fieldName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object`);
  }
  return value;
}

function normalizeDeviceIdOrNull(value) {
  if (value === null) {
    return null;
  }
  return requireString(value, 'deviceId');
}

async function rememberSocketDevice(socket, userId, deviceId) {
  return await rememberE2eeSocketDevice({
    socket,
    userId: requireString(userId, 'userId'),
    deviceId: requireString(deviceId, 'deviceId')
  });
}

export async function broadcastIdentitySetupChanged({ serverProfileId, userId, device }) {
  const state = await getDeviceState({ serverProfileId, userId, deviceId: null });
  await broadcastE2eeEventToUser({ userId, event: 'e2eeUserDeviceIdentityChanged', data: {
    serverProfileId, userId, device, revokedDeviceIds: [], affectedRoomIds: [], previousUserIdentityRoot: null,
    activeUserIdentityRoot: state.activeUserIdentityRoot, localUser: true
  } });
}

async function broadcastDeviceLinkDecision(result, userId) {
  if (!['approved', 'rejected', 'expired'].includes(result.outcome)) return;
  await broadcastE2eeEventToUser({
    userId,
    event: 'e2eeDeviceLinkRequestDecided',
    data: {
      serverProfileId: result.serverProfileId,
      linkRequest: result.linkRequest,
      device: result.device
    }
  });
}

async function broadcastIdentityChangedToAffectedRoomDevices(result, localUserId) {
  const changedUserId = requireString(localUserId, 'localUserId');
  const affectedMembers = await listActiveRoomMlsMemberDevicesForRooms({
    roomIds: result.affectedRoomIds,
    excludeUserId: changedUserId
  });
  const affectedUserIds = new Set();
  for (const member of affectedMembers) {
    affectedUserIds.add(requireString(member.userId, 'affected room MLS member userId'));
  }
  const payloadBase = {
    serverProfileId: result.serverProfileId,
    userId: changedUserId,
    device: result.device,
    revokedDeviceIds: result.revokedDeviceIds,
    previousUserIdentityRoot: result.previousUserIdentityRoot,
    activeUserIdentityRoot: result.activeUserIdentityRoot
  };
  for (const member of affectedMembers) {
    await broadcastE2eeRoomEventToDevice({
      roomId: requireString(member.roomId, 'affected room MLS member roomId'),
      userId: requireString(member.userId, 'affected room MLS member userId'),
      deviceId: requireString(member.deviceId, 'affected room MLS member deviceId'),
      membershipGeneration: member.membershipGeneration ?? null,
      event: 'e2eeUserDeviceIdentityChanged',
      data: {
        ...payloadBase,
        affectedRoomIds: [member.roomId],
        localUser: false
      },
      surface: 'e2ee_identity_changed_room_member_socket_send'
    });
  }
  return affectedUserIds.size;
}

export { broadcastIdentityChangedToAffectedRoomDevices };

class E2eeBaseHandler extends BaseHandler {
  constructor({ event, responseEvent }) {
    super();
    this.auditLog = false;
    this.handlerName = this.constructor.name;
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_IDENTITY;
    this.metadata = {
      event,
      category: 'e2ee',
      responseEvent
    };
  }

  async handleError(socket, message, context, error) {
    logSocketHandlerError(logger, `${this.handlerName} failed`, {
      error: error.message,
      stack: error.stack,
      messageType: message?.event,
      userId: context.user?.id,
      socketId: socket?.id
    }, error);

    await sendError(socket, {
      code: typeof error?.code === 'string' && error.code ? error.code : 'E2EE_DEVICE_IDENTITY_ERROR',
      message: clientSocketErrorMessage(error),
      id: message?.id
    });
  }
}

export class E2eeGetDeviceStateHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetDeviceState',
      responseEvent: 'e2eeDeviceState'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'deviceId'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    normalizeDeviceIdOrNull(data.deviceId);
  }

  async execute(socket, message, context) {
    const data = message.data;
    const state = await getDeviceState({
      userId: context.user.id,
      serverProfileId: data.serverProfileId,
      deviceId: data.deviceId
    });
    if (data.deviceId !== null) {
      const binding = await rememberSocketDevice(socket, context.user.id, data.deviceId);
      if (binding.status === 'connection-retired') return null;
    }

    await this.sendSuccess(socket, {
      event: 'e2eeDeviceState',
      data: state,
      id: message.id
    });
    return {
      trustedDeviceCount: state.trustedDevices.length,
      pendingLinkRequestCount: state.pendingLinkRequests.length
    };
  }
}

export class E2eeGetDeviceLinkDecisionHandler extends E2eeBaseHandler {
  constructor() {
    super({ event: 'e2eeGetDeviceLinkDecision', responseEvent: 'e2eeDeviceLinkDecision' });
    this.requiredPermissions = [];
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'requestingDeviceId'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.requestingDeviceId, 'requestingDeviceId');
  }

  async execute(socket, message, context) {
    const result = await getDeviceLinkDecision({ ...message.data, userId: context.user.id });
    await this.sendSuccess(socket, { event: 'e2eeDeviceLinkDecision', data: result, id: message.id });
    return { outcome: result.outcome };
  }
}

export class E2eeListDevicesHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeListDevices',
      responseEvent: 'e2eeDevicesListed'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
  }

  async execute(socket, message, context) {
    const state = await getDeviceState({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      deviceId: null
    });
    const data = {
      serverProfileId: state.serverProfileId,
      devices: state.trustedDevices,
      pendingLinkRequests: state.pendingLinkRequests
    };

    await this.sendSuccess(socket, {
      event: 'e2eeDevicesListed',
      data,
      id: message.id
    });
    return {
      deviceCount: data.devices.length,
      pendingLinkRequestCount: data.pendingLinkRequests.length
    };
  }
}

export class E2eeRegisterFirstDeviceHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeRegisterFirstDevice',
      responseEvent: 'e2eeFirstDeviceRegistered'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'device', 'rootDelegationCertificate'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    if (!data.device || typeof data.device !== 'object' || Array.isArray(data.device)) {
      throw new Error('device is required');
    }
  }

  async execute(socket, message, context) {
    const result = await registerFirstDevice({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      device: message.data.device,
      rootDelegationCertificate: message.data.rootDelegationCertificate
    });
    if (result.outcome === 'registered') {
      await broadcastIdentitySetupChanged({ serverProfileId: result.serverProfileId, userId: context.user.id, device: result.device });
      const binding = await rememberSocketDevice(socket, context.user.id, result.device.deviceId);
      if (binding.status === 'connection-retired') return null;
    }

    await this.sendSuccess(socket, {
      event: 'e2eeFirstDeviceRegistered',
      data: result,
      id: message.id
    });
    return {
      deviceId: result.device?.deviceId ?? null
    };
  }
}

export class E2eeCreateAccountReauthTokenHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeCreateAccountReauthToken',
      responseEvent: 'e2eeAccountReauthTokenCreated'
    });
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_ACCOUNT_REAUTH;
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'password', 'purpose'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.password, 'password');
    if (requireString(data.purpose, 'purpose') !== 'replace-e2ee-identity') {
      const error = new Error('unsupported account reauth purpose');
      error.code = 'E2EE_REAUTH_TOKEN_INVALID';
      throw error;
    }
  }

  async execute(socket, message, context) {
    const result = await createAccountReauthToken({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      password: message.data.password,
      purpose: message.data.purpose
    });

    await this.sendSuccess(socket, {
      event: 'e2eeAccountReauthTokenCreated',
      data: result,
      id: message.id
    });
    return {
      purpose: result.purpose,
      expiresAt: result.expiresAt
    };
  }
}

export class E2eeBeginIdentityReplacementHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeBeginIdentityReplacement',
      responseEvent: 'e2eeIdentityReplacementBegun'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, [
      'serverProfileId',
      'device',
      'untrustDeviceIds',
      'takeoverReplacementId',
      'accountReauthToken',
      'dangerConfirmation'
    ], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    // accountReauthToken is the accountReauthProof for this replacement request.
    requireString(data.accountReauthToken, 'accountReauthToken');
    if (requireString(data.dangerConfirmation, 'dangerConfirmation') !== 'replace-e2ee-identity') {
      throw new Error('explicit E2EE identity replacement confirmation is required');
    }
    if (!data.device || typeof data.device !== 'object' || Array.isArray(data.device)) {
      throw new Error('device is required');
    }
  }

  async execute(socket, message, context) {
    const result = await beginIdentityReplacement({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      device: message.data.device,
      accountReauthToken: message.data.accountReauthToken,
      untrustDeviceIds: message.data.untrustDeviceIds,
      takeoverReplacementId: message.data.takeoverReplacementId
    });

    await broadcastIdentitySetupChanged({ serverProfileId: result.serverProfileId, userId: context.user.id, device: result.device });
    await this.sendSuccess(socket, {
      event: 'e2eeIdentityReplacementBegun',
      data: result,
      id: message.id
    });

    return {
      replacementId: result.replacement.replacementId,
      replacementDeviceId: result.device.deviceId,
      affectedRoomCount: result.rooms.length
    };
  }
}

export class E2eeCompleteIdentityReplacementHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeCompleteIdentityReplacement',
      responseEvent: 'e2eeIdentityReplacementCompleted'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, [
      'serverProfileId',
      'replacementId',
      'deviceId',
      'signedCertificate'
    ], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.replacementId, 'replacementId');
    requireString(data.deviceId, 'deviceId');
    requirePlainObject(data.signedCertificate, 'signedCertificate');
  }

  async execute(socket, message, context) {
    const result = await completeIdentityReplacement({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      replacementId: message.data.replacementId,
      deviceId: message.data.deviceId,
      signedCertificate: message.data.signedCertificate
    });
    const responseData = {
      serverProfileId: result.serverProfileId,
      replacementId: result.replacementId,
      device: result.device,
      revokedDeviceIds: result.revokedDeviceIds,
      affectedRoomIds: result.affectedRoomIds,
      activeUserIdentityRoot: result.activeUserIdentityRoot
    };
    await broadcastE2eeEventToUser({
      userId: context.user.id,
      event: 'e2eeUserDeviceIdentityChanged',
      data: {
        serverProfileId: result.serverProfileId,
        userId: context.user.id,
        device: result.device,
        revokedDeviceIds: result.revokedDeviceIds,
        affectedRoomIds: result.affectedRoomIds,
        previousUserIdentityRoot: result.previousUserIdentityRoot,
        activeUserIdentityRoot: result.activeUserIdentityRoot,
        localUser: true
      }
    });
    const affectedUserCount = await broadcastIdentityChangedToAffectedRoomDevices(result, context.user.id);
    const binding = await rememberSocketDevice(socket, context.user.id, result.device.deviceId);
    if (binding.status === 'connection-retired') return null;
    await this.sendSuccess(socket, {
      event: 'e2eeIdentityReplacementCompleted',
      data: responseData,
      id: message.id
    });
    return {
      replacementId: result.replacementId,
      deviceId: result.device.deviceId,
      revokedDeviceCount: result.revokedDeviceIds.length,
      affectedRoomCount: result.affectedRoomIds.length,
      affectedUserCount
    };
  }
}

export class E2eeAbandonIdentityReplacementHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeAbandonIdentityReplacement',
      responseEvent: 'e2eeIdentityReplacementAbandoned'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, [
      'serverProfileId',
      'replacementId',
      'deviceId',
      'dangerConfirmation'
    ], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.replacementId, 'replacementId');
    requireString(data.deviceId, 'deviceId');
    if (requireString(data.dangerConfirmation, 'dangerConfirmation') !== 'abandon-e2ee-identity-replacement') {
      throw new Error('explicit E2EE identity replacement abandon confirmation is required');
    }
  }

  async execute(socket, message, context) {
    const result = await abandonIdentityReplacement({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      replacementId: message.data.replacementId,
      deviceId: message.data.deviceId
    });
    await this.sendSuccess(socket, {
      event: 'e2eeIdentityReplacementAbandoned',
      data: result,
      id: message.id
    });
    return {
      replacementId: result.replacementId,
      deviceId: result.deviceId,
      status: result.status
    };
  }
}

export class E2eeCreateDeviceLinkRequestHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeCreateDeviceLinkRequest',
      responseEvent: 'e2eeDeviceLinkRequestCreated'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'device', 'verifierHash'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.verifierHash, 'verifierHash');
    if (!data.device || typeof data.device !== 'object' || Array.isArray(data.device)) {
      throw new Error('device is required');
    }
  }

  async execute(socket, message, context) {
    const result = await createLinkRequest({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      device: message.data.device,
      verifierHash: message.data.verifierHash
    });

    if (result.outcome === 'pending') {
      await broadcastE2eeEventToUser({
        userId: context.user.id,
        event: 'e2eeDeviceLinkRequestPending',
        data: {
          serverProfileId: result.serverProfileId,
          linkRequest: result.linkRequest
        }
      });
    } else {
      await broadcastDeviceLinkDecision(result, context.user.id);
    }
    await this.sendSuccess(socket, {
      event: 'e2eeDeviceLinkRequestCreated',
      data: result,
      id: message.id
    });
    return {
      requestId: result.linkRequest.requestId
    };
  }
}

export class E2eeApproveDeviceLinkRequestHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeApproveDeviceLinkRequest',
      responseEvent: 'e2eeDeviceLinkRequestApproved'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(
      message,
      ['serverProfileId', 'requestId', 'approverDeviceId', 'approvedAt', 'approvedCredential', 'rootDelegationCertificate', 'approvalSignature'],
      this.handlerName
    );
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.requestId, 'requestId');
    requireString(data.approverDeviceId, 'approverDeviceId');
    requireString(data.approvedAt, 'approvedAt');
    requireString(data.approvedCredential, 'approvedCredential');
    requirePlainObject(data.rootDelegationCertificate, 'rootDelegationCertificate');
    requireString(data.approvalSignature, 'approvalSignature');
  }

  async execute(socket, message, context) {
    const result = await approveLinkRequest({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      requestId: message.data.requestId,
      approverDeviceId: message.data.approverDeviceId,
      approvedAt: message.data.approvedAt,
      approvedCredential: message.data.approvedCredential,
      rootDelegationCertificate: message.data.rootDelegationCertificate,
      approvalSignature: message.data.approvalSignature
    });
    const binding = await rememberSocketDevice(socket, context.user.id, message.data.approverDeviceId);
    if (binding.status === 'connection-retired') return null;

    await broadcastDeviceLinkDecision(result, context.user.id);
    await this.sendSuccess(socket, {
      event: 'e2eeDeviceLinkRequestApproved',
      data: result,
      id: message.id
    });
    return {
      outcome: result.outcome,
      requestId: result.linkRequest?.requestId ?? null,
      deviceId: result.device?.deviceId ?? null
    };
  }
}

export class E2eeRejectDeviceLinkRequestHandler extends E2eeBaseHandler {
  constructor() {
    super({
      event: 'e2eeRejectDeviceLinkRequest',
      responseEvent: 'e2eeDeviceLinkRequestRejected'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(
      message,
      ['serverProfileId', 'requestId', 'rejectorDeviceId'],
      this.handlerName
    );
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.requestId, 'requestId');
    requireString(data.rejectorDeviceId, 'rejectorDeviceId');
  }

  async execute(socket, message, context) {
    const result = await rejectLinkRequest({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      requestId: message.data.requestId,
      rejectorDeviceId: message.data.rejectorDeviceId
    });
    const binding = await rememberSocketDevice(socket, context.user.id, message.data.rejectorDeviceId);
    if (binding.status === 'connection-retired') return null;

    await broadcastDeviceLinkDecision(result, context.user.id);
    await this.sendSuccess(socket, {
      event: 'e2eeDeviceLinkRequestRejected',
      data: result,
      id: message.id
    });
    return {
      outcome: result.outcome,
      requestId: result.linkRequest?.requestId ?? null
    };
  }
}

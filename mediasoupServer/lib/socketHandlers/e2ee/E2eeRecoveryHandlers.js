import { broadcastIdentitySetupChanged } from './E2eeDeviceHandlers.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { sendError } from '../../socketMessageUtils.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import {
  finishRecoveryLogin,
  finishRecoveryRegistration,
  getRecoveryMetadata,
  startRecoveryLogin,
  startRecoveryRegistration
} from '../../e2eeRecovery/opaqueOperations.js';
import {
  fetchRecoveryBackup,
  uploadRecoveryBackup
} from '../../e2eeRecovery/backupStorage.js';
import { getRecoveryHistoryCoverage, getRecoveryHistoryPage, settleRecoveryHistoryRestore, uploadRecoveryHistoryRecords } from '../../e2eeRecovery/historyBackup.js';
import {
  createThresholdRecoveryRequest,
  submitRecoveryConsent,
  submitRecoveryProviderCheck,
  submitRecoveryProviderWarningOverride,
  submitThresholdRecoveryApproval
} from '../../e2eeRecovery/consentApprovalThreshold.js';
import { registerRecoveredDevice } from '../../e2eeIdentityReplacementDb.js';
import {
  getRecoveryAdminState,
  enrollRecoveryProviderIdentityKey,
  updateRecoveryAdminPolicy
} from '../../e2eeRecovery/administration.js';
import { rememberE2eeSocketDevice } from '../../e2eeSocketEvents.js';
import Logger from '../../Logger.js';
import { clientSocketErrorMessage, logSocketHandlerError } from '../base/expectedErrors.js';

const logger = new Logger('E2eeRecoveryHandlers');

const SOCKET_DEVICE_ID_FIELDS = Object.freeze([
  'setupDeviceId',
  'signedByDeviceId',
  'recoveredDeviceId',
  'requestingDeviceId'
]);

function assertDataObject(message, label) {
  const data = message?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${label} data is required`);
  }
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

function recoverySocketDeviceId(data) {
  for (const fieldName of SOCKET_DEVICE_ID_FIELDS) {
    if (typeof data[fieldName] === 'string' && data[fieldName]) {
      return data[fieldName];
    }
  }
  if (typeof data?.device?.deviceId === 'string' && data.device.deviceId) {
    return data.device.deviceId;
  }
  return null;
}

async function rememberSocketDevice(socket, userId, deviceId) {
  return await rememberE2eeSocketDevice({
    socket,
    userId: requireString(userId, 'userId'),
    deviceId: requireString(deviceId, 'deviceId')
  });
}

const RECOVERY_READ_EVENTS = new Set(['e2eeGetRecoveryMetadata', 'e2eeGetRecoveryAdminState']);
const RECOVERY_HISTORY_EVENTS = new Set(['e2eeUploadRecoveryHistoryRecords', 'e2eeGetRecoveryHistoryCoverage', 'e2eeGetRecoveryHistoryPage', 'e2eeSettleRecoveryHistoryRestore']);

function recoveryRateLimitPolicyId(event) {
  if (RECOVERY_HISTORY_EVENTS.has(event)) return RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY_HISTORY;
  if (RECOVERY_READ_EVENTS.has(event)) return RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY_READ;
  return RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY;
}

class E2eeRecoveryBaseHandler extends BaseHandler {
  constructor({ event, responseEvent, executeRecovery }) {
    super();
    this.auditLog = false;
    this.handlerName = this.constructor.name;
    this.rateLimitPolicyId = recoveryRateLimitPolicyId(event);
    this.executeRecovery = executeRecovery;
    this.metadata = {
      event,
      category: 'e2ee',
      responseEvent
    };
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    assertDataObject(message, this.handlerName);
  }

  async execute(socket, message, context) {
    const data = await this.executeRecovery({
      userId: context.user.id,
      data: message.data
    });
    if (this.metadata.event === 'e2eeRegisterRecoveredDevice') {
      await broadcastIdentitySetupChanged({ serverProfileId: data.serverProfileId, userId: context.user.id, device: data.device });
    }
    const socketDeviceId = recoverySocketDeviceId(message.data);
    if (socketDeviceId !== null) {
      const binding = await rememberSocketDevice(socket, context.user.id, socketDeviceId);
      if (binding.status === 'connection-retired') return null;
    }
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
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
      code: typeof error.code === 'string' && error.code ? error.code : 'E2EE_RECOVERY_ERROR',
      message: clientSocketErrorMessage(error),
      id: message?.id
    });
  }
}

export class E2eeGetRecoveryMetadataHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetRecoveryMetadata',
      responseEvent: 'e2eeRecoveryMetadata',
      executeRecovery: getRecoveryMetadata
    });
  }
}

export class E2eeStartRecoveryRegistrationHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeStartRecoveryRegistration',
      responseEvent: 'e2eeRecoveryRegistrationStarted',
      executeRecovery: startRecoveryRegistration
    });
  }
}

export class E2eeFinishRecoveryRegistrationHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeFinishRecoveryRegistration',
      responseEvent: 'e2eeRecoveryRegistrationFinished',
      executeRecovery: finishRecoveryRegistration
    });
  }
}

export class E2eeStartRecoveryLoginHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeStartRecoveryLogin',
      responseEvent: 'e2eeRecoveryLoginStarted',
      executeRecovery: startRecoveryLogin
    });
  }
}

export class E2eeFinishRecoveryLoginHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeFinishRecoveryLogin',
      responseEvent: 'e2eeRecoveryLoginFinished',
      executeRecovery: finishRecoveryLogin
    });
  }
}

export class E2eeUploadRecoveryBackupHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeUploadRecoveryBackup',
      responseEvent: 'e2eeRecoveryBackupUploaded',
      executeRecovery: uploadRecoveryBackup
    });
  }
}

export class E2eeFetchRecoveryBackupHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeFetchRecoveryBackup',
      responseEvent: 'e2eeRecoveryBackupFetched',
      executeRecovery: fetchRecoveryBackup
    });
  }
}

export class E2eeUploadRecoveryHistoryRecordsHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({ event: 'e2eeUploadRecoveryHistoryRecords', responseEvent: 'e2eeRecoveryHistoryRecordsUploaded', executeRecovery: uploadRecoveryHistoryRecords });
    this.requiredPermissions = [];
  }
}

export class E2eeGetRecoveryHistoryCoverageHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({ event: 'e2eeGetRecoveryHistoryCoverage', responseEvent: 'e2eeRecoveryHistoryCoverage', executeRecovery: getRecoveryHistoryCoverage });
    this.requiredPermissions = [];
  }
}

export class E2eeGetRecoveryHistoryPageHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({ event: 'e2eeGetRecoveryHistoryPage', responseEvent: 'e2eeRecoveryHistoryPage', executeRecovery: getRecoveryHistoryPage });
    this.requiredPermissions = [];
  }
}

export class E2eeSettleRecoveryHistoryRestoreHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({ event: 'e2eeSettleRecoveryHistoryRestore', responseEvent: 'e2eeRecoveryHistoryRestoreSettled', executeRecovery: settleRecoveryHistoryRestore });
    this.requiredPermissions = [];
  }
}

export class E2eeSubmitRecoveryConsentHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSubmitRecoveryConsent',
      responseEvent: 'e2eeRecoveryConsentSubmitted',
      executeRecovery: submitRecoveryConsent
    });
  }
}

export class E2eeCreateThresholdRecoveryRequestHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCreateThresholdRecoveryRequest',
      responseEvent: 'e2eeThresholdRecoveryRequestCreated',
      executeRecovery: createThresholdRecoveryRequest
    });
  }
}

export class E2eeSubmitThresholdRecoveryApprovalHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSubmitThresholdRecoveryApproval',
      responseEvent: 'e2eeThresholdRecoveryApprovalSubmitted',
      executeRecovery: null
    });
  }

  async execute(socket, message, context) {
    const allowed = await context.permissions.can(context.user.id, 'e2ee.recovery.admin');
    if (!allowed) {
      throw new Error('e2ee.recovery.admin permission is required');
    }
    const data = await submitThresholdRecoveryApproval({
      adminUserId: context.user.id,
      data: message.data
    });
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
    };
  }
}

export class E2eeSubmitRecoveryProviderCheckHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSubmitRecoveryProviderCheck',
      responseEvent: 'e2eeRecoveryProviderCheckSubmitted',
      executeRecovery: null
    });
  }

  async execute(socket, message, context) {
    const allowed = await context.permissions.can(context.user.id, 'e2ee.recovery.admin');
    if (!allowed) {
      throw new Error('e2ee.recovery.admin permission is required');
    }
    const data = await submitRecoveryProviderCheck({
      adminUserId: context.user.id,
      data: message.data
    });
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
    };
  }
}

export class E2eeSubmitRecoveryProviderWarningOverrideHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSubmitRecoveryProviderWarningOverride',
      responseEvent: 'e2eeRecoveryProviderCheckSubmitted',
      executeRecovery: submitRecoveryProviderWarningOverride
    });
  }
}

export class E2eeRegisterRecoveredDeviceHandler extends E2eeRecoveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeRegisterRecoveredDevice',
      responseEvent: 'e2eeRecoveredDeviceRegistered',
      executeRecovery: registerRecoveredDevice
    });
  }
}

class E2eeRecoveryAdminBaseHandler extends E2eeRecoveryBaseHandler {
  async requireRecoveryAdmin(context) {
    const allowed = await context.permissions.can(context.user.id, 'e2ee.recovery.admin');
    if (!allowed) {
      throw new Error('e2ee.recovery.admin permission is required');
    }
  }
}

export class E2eeGetRecoveryAdminStateHandler extends E2eeRecoveryAdminBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetRecoveryAdminState',
      responseEvent: 'e2eeRecoveryAdminState',
      executeRecovery: null
    });
  }

  async execute(socket, message, context) {
    await this.requireRecoveryAdmin(context);
    const data = await getRecoveryAdminState();
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
    };
  }
}

export class E2eeUpdateRecoveryPolicyHandler extends E2eeRecoveryAdminBaseHandler {
  constructor() {
    super({
      event: 'e2eeUpdateRecoveryPolicy',
      responseEvent: 'e2eeRecoveryPolicyUpdated',
      executeRecovery: null
    });
  }

  async execute(socket, message, context) {
    await this.requireRecoveryAdmin(context);
    const data = await updateRecoveryAdminPolicy({ data: message.data });
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
    };
  }
}

export class E2eeEnrollRecoveryProviderKeyHandler extends E2eeRecoveryAdminBaseHandler {
  constructor() {
    super({
      event: 'e2eeEnrollRecoveryProviderKey',
      responseEvent: 'e2eeRecoveryProviderKeyEnrolled',
      executeRecovery: null
    });
  }

  async execute(socket, message, context) {
    await this.requireRecoveryAdmin(context);
    const data = await enrollRecoveryProviderIdentityKey({
      providerId: message.data.providerId,
      identityPublicKey: message.data.identityPublicKey
    });
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
    };
  }
}

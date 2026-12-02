import { BaseHandler } from '../base/BaseHandler.js';
import { sendError } from '../../socketMessageUtils.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { broadcastE2eeEventToUser, rememberE2eeSocketDevice } from '../../e2eeSocketEvents.js';
import {
  fetchRootEscrowBlob,
  finalizePendingDeviceRevocation,
  getActiveRootRow,
  listCertificatesForUser,
  listPendingDeviceRevocations,
  revokeDelegationCertificate,
  storeDelegationCertificate,
  storeRootEscrowBlob
} from '../../e2eeRootAuthorityDb.js';
import { requireRecoveryRetrievalGateSatisfied } from '../../e2eeRecovery/authGates.js';
import { db } from '../../kyselyDb.js';
import { broadcastIdentityChangedToAffectedRoomDevices } from './E2eeDeviceHandlers.js';
import Logger from '../../Logger.js';
import { clientSocketErrorMessage, logSocketHandlerError } from '../base/expectedErrors.js';

const logger = new Logger('E2eeRootAuthorityHandlers');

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

function requireSafeInteger(value, fieldName) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${fieldName} must be a safe integer`);
  }
  return value;
}

function requirePlainObject(value, fieldName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object`);
  }
  return value;
}

function requireArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
  return value;
}

function requireSignedCertificate(value, fieldName) {
  const signed = requirePlainObject(value, fieldName);
  requirePlainObject(signed.certificate, `${fieldName}.certificate`);
  requireString(signed.signature, `${fieldName}.signature`);
}

function requireSignedRevocation(value, fieldName) {
  const signed = requirePlainObject(value, fieldName);
  requirePlainObject(signed.revocation, `${fieldName}.revocation`);
  requireString(signed.signature, `${fieldName}.signature`);
}

class E2eeRootAuthorityBaseHandler extends BaseHandler {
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
      code: typeof error?.code === 'string' && error.code ? error.code : 'E2EE_ROOT_AUTHORITY_ERROR',
      message: clientSocketErrorMessage(error),
      id: message?.id
    });
  }
}

export class E2eeStoreRootDelegationCertificateHandler extends E2eeRootAuthorityBaseHandler {
  constructor() {
    super({
      event: 'e2eeStoreRootDelegationCertificate',
      responseEvent: 'e2eeRootDelegationCertificateStored'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'signedCertificate', 'certificateChain'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireSignedCertificate(data.signedCertificate, 'signedCertificate');
    requireArray(data.certificateChain, 'certificateChain').forEach((entry, index) => {
      requireSignedCertificate(entry, `certificateChain[${index}]`);
    });
  }

  async execute(socket, message, context) {
    const result = await storeDelegationCertificate({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      signedCertificate: message.data.signedCertificate,
      certificateChain: message.data.certificateChain
    });
    await this.sendSuccess(socket, {
      event: 'e2eeRootDelegationCertificateStored',
      data: result,
      id: message.id
    });
    await broadcastE2eeEventToUser({
      userId: context.user.id,
      event: 'e2eeRootDelegationCertificateIssued',
      data: {
        serverProfileId: result.serverProfileId,
        userId: result.userId,
        certificate: result.certificate
      }
    });
    return {
      certificateHash: result.certificate.certificateHash,
      subjectDeviceId: result.certificate.subjectDeviceId
    };
  }
}

export class E2eeRevokeRootDelegationCertificateHandler extends E2eeRootAuthorityBaseHandler {
  constructor() {
    super({
      event: 'e2eeRevokeRootDelegationCertificate',
      responseEvent: 'e2eeRootDelegationCertificateRevoked'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'signedRevocation', 'signerPublicKey', 'signerCertificateChain'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireSignedRevocation(data.signedRevocation, 'signedRevocation');
    requireString(data.signerPublicKey, 'signerPublicKey');
    requireArray(data.signerCertificateChain, 'signerCertificateChain').forEach((entry, index) => {
      requireSignedCertificate(entry, `signerCertificateChain[${index}]`);
    });
  }

  async execute(socket, message, context) {
    const result = await revokeDelegationCertificate({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      signedRevocation: message.data.signedRevocation,
      signerPublicKey: message.data.signerPublicKey,
      signerCertificateChain: message.data.signerCertificateChain
    });
    const revokedPayload = {
      serverProfileId: result.serverProfileId,
      userId: result.userId,
      certificateHash: result.certificateHash,
      revocation: result.revocation,
      revocationPending: result.revocationPending,
      pendingRemovalRoomIds: result.revocationPending ? result.affectedRoomIds : []
    };
    await this.sendSuccess(socket, {
      event: 'e2eeRootDelegationCertificateRevoked',
      data: revokedPayload,
      id: message.id
    });
    await broadcastE2eeEventToUser({
      userId: context.user.id,
      event: 'e2eeRootDelegationCertificateRevoked',
      data: revokedPayload
    });
    const identityChanged = {
      serverProfileId: result.serverProfileId,
      userId: context.user.id,
      device: result.device,
      revokedDeviceIds: result.revokedDeviceIds,
      affectedRoomIds: result.affectedRoomIds,
      previousUserIdentityRoot: result.previousUserIdentityRoot,
      activeUserIdentityRoot: result.activeUserIdentityRoot,
      localUser: true
    };
    await broadcastE2eeEventToUser({
      userId: context.user.id,
      event: 'e2eeUserDeviceIdentityChanged',
      data: identityChanged
    });
    await broadcastIdentityChangedToAffectedRoomDevices(result, context.user.id);
    for (const settlement of result.historyTransferSettlements) {
      if (settlement.transferKind !== 'linked_device') continue;
      const data = { serverProfileId: result.serverProfileId, roomId: settlement.roomId,
        requestId: settlement.requestId, transferKind: settlement.transferKind };
      if (settlement.status === 'pending') {
        await broadcastE2eeEventToUser({ userId: settlement.requesterUserId, event: 'e2eeRoomHistoryTransferRequestPending',
          data: { ...data, requesterDeviceId: settlement.requesterDeviceId } });
      } else {
        await broadcastE2eeEventToUser({ userId: settlement.requesterUserId, event: 'e2eeRoomHistoryTransferRequestDecided',
          data: { ...data, outcome: 'failed' } });
      }
    }
    return {
      certificateHash: result.certificateHash
    };
  }
}

export class E2eeListRootDelegationCertificatesHandler extends E2eeRootAuthorityBaseHandler {
  constructor() {
    super({
      event: 'e2eeListRootDelegationCertificates',
      responseEvent: 'e2eeRootDelegationCertificatesListed'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
  }

  async execute(socket, message, context) {
    const activeRoot = await getActiveRootRow({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId
    });
    if (!activeRoot) {
      throw new Error('active E2EE user identity root was not found');
    }
    const certificates = await listCertificatesForUser({
      userId: context.user.id,
      rootGeneration: activeRoot.generation
    });
    const result = {
      serverProfileId: message.data.serverProfileId,
      userId: context.user.id,
      activeRootGeneration: activeRoot.generation,
      certificates
    };
    await this.sendSuccess(socket, {
      event: 'e2eeRootDelegationCertificatesListed',
      data: result,
      id: message.id
    });
    return {
      activeRootGeneration: activeRoot.generation,
      certificateCount: certificates.length
    };
  }
}

export class E2eeListPendingDeviceRevocationsHandler extends E2eeRootAuthorityBaseHandler {
  constructor() {
    super({
      event: 'e2eeListPendingDeviceRevocations',
      responseEvent: 'e2eePendingDeviceRevocationsListed'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
  }

  async execute(socket, message, context) {
    const listed = await listPendingDeviceRevocations({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId
    });
    const pendingRevocations = [];
    for (const pending of listed.pendingRevocations) {
      if (pending.pendingRemovalRoomIds.length > 0) {
        pendingRevocations.push(pending);
        continue;
      }
      const finalized = await finalizePendingDeviceRevocation({
        serverProfileId: listed.serverProfileId,
        deviceId: pending.deviceId
      });
      if (!finalized) {
        continue;
      }
      await broadcastE2eeEventToUser({
        userId: context.user.id,
        event: 'e2eeUserDeviceIdentityChanged',
        data: {
          serverProfileId: finalized.serverProfileId,
          userId: finalized.userId,
          device: finalized.device,
          revokedDeviceIds: [finalized.device.deviceId],
          affectedRoomIds: [],
          previousUserIdentityRoot: finalized.activeRoot,
          activeUserIdentityRoot: finalized.activeRoot,
          localUser: true
        }
      });
    }
    const result = {
      serverProfileId: listed.serverProfileId,
      userId: listed.userId,
      pendingRevocations
    };
    await this.sendSuccess(socket, {
      event: 'e2eePendingDeviceRevocationsListed',
      data: result,
      id: message.id
    });
    return {
      pendingRevocationCount: result.pendingRevocations.length
    };
  }
}

export class E2eeStoreRootEscrowBlobHandler extends E2eeRootAuthorityBaseHandler {
  constructor() {
    super({
      event: 'e2eeStoreRootEscrowBlob',
      responseEvent: 'e2eeRootEscrowBlobStored'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'enrollingDeviceId', 'registrationSessionId', 'rootGeneration', 'envelope', 'signedEnrollment'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.enrollingDeviceId, 'enrollingDeviceId');
    requireString(data.registrationSessionId, 'registrationSessionId');
    requireSafeInteger(data.rootGeneration, 'rootGeneration');
    requirePlainObject(data.envelope, 'envelope');
    requirePlainObject(data.signedEnrollment, 'signedEnrollment');
  }

  async execute(socket, message, context) {
    const binding = await rememberE2eeSocketDevice({
      socket,
      userId: context.user.id,
      deviceId: message.data.enrollingDeviceId
    });
    if (binding.status === 'connection-retired') return null;
    const result = await storeRootEscrowBlob({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      enrollingDeviceId: message.data.enrollingDeviceId,
      registrationSessionId: message.data.registrationSessionId,
      rootGeneration: message.data.rootGeneration,
      envelope: message.data.envelope,
      signedEnrollment: message.data.signedEnrollment
    });
    await this.sendSuccess(socket, {
      event: 'e2eeRootEscrowBlobStored',
      data: result,
      id: message.id
    });
    return {
      rootGeneration: result.escrow.rootGeneration,
      escrowBlobId: result.escrow.id
    };
  }
}

export class E2eeFetchRootEscrowBlobHandler extends E2eeRootAuthorityBaseHandler {
  constructor() {
    super({
      event: 'e2eeFetchRootEscrowBlob',
      responseEvent: 'e2eeRootEscrowBlobFetched'
    });
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = assertExactData(message, ['serverProfileId', 'recordId', 'rootGeneration', 'recoveryLoginToken'], this.handlerName);
    requireString(data.serverProfileId, 'serverProfileId');
    requireString(data.recordId, 'recordId');
    requireSafeInteger(data.rootGeneration, 'rootGeneration');
    requireString(data.recoveryLoginToken, 'recoveryLoginToken');
  }

  async execute(socket, message, context) {
    await db().transaction().execute(async (trx) => {
      // the retrieval gate is a single-use recovery-login token minted by
      // an accepted OPAQUE login. Retrieval steps of the ceremony PRESENT it
      // without consuming it.
      await requireRecoveryRetrievalGateSatisfied(trx, {
        recordId: message.data.recordId,
        userId: context.user.id,
        serverProfileId: message.data.serverProfileId,
        recoveryLoginToken: message.data.recoveryLoginToken
      });
    });
    const result = await fetchRootEscrowBlob({
      userId: context.user.id,
      serverProfileId: message.data.serverProfileId,
      rootGeneration: message.data.rootGeneration
    });
    await this.sendSuccess(socket, {
      event: 'e2eeRootEscrowBlobFetched',
      data: result,
      id: message.id
    });
    return {
      rootGeneration: result.escrow.rootGeneration,
      escrowBlobId: result.escrow.id
    };
  }
}

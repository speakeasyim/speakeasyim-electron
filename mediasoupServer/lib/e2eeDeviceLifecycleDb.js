import crypto from 'crypto';
import { readPendingIdentityReplacementInTransaction } from './e2eeIdentityReplacementDb.js';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'kysely';
import { assertSignedRootCertificateIds } from '../../shared/e2eeIdentityIdContract.mjs';
import { rootDelegationRefusalForError } from '../../shared/e2eeRootDelegationValidityContract.mjs';
import { insertDelegationCertificateInTransaction, readDelegationCertificateInTransaction } from './e2eeRootAuthorityDb.js';
import { db, isPostgres } from './kyselyDb.js';
import { normalizeDate } from './serverDateTime.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { resolveUserAuthorityRoomIdsInTransaction } from './e2eeAuthoritySubjects.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction } from './e2eeRoomAuthorityTransitions.js';
import { recordDeviceTrustEpochChange } from './privateRoomMembership/membershipEffects.js';
import {
  E2EE_DEVICE_TRUST_STATE,
  activeRootResponse,
  assertDevicePersistenceReady,
  assertPlainObject,
  canonicalJsonBytes,
  createCodedError,
  decodeBase64Url,
  decodePublicDeviceCredential,
  encodeBase64Url,
  lockE2eeRootAuthorityInTransaction,
  lockForUpdate,
  mapDeviceRow,
  normalizeApprovedLinkedCredentialInTransaction,
  normalizeDevicePayloadInTransaction,
  requireEligibleE2eeDevice,
  requireServerProfileIdMatchesInTransaction,
  requireString,
  requireUuid,
  signedCertificatePayload,
  toIsoString,
  verifyEd25519Signature,
  requireDeviceMatchesActiveRoot
} from './e2eeDeviceCredentialDb.js';

const LINK_REQUEST_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  EXPIRED: 'expired'
});

const APPROVAL_PAYLOAD_FIELDS = Object.freeze([
  'serverProfileId',
  'requestId',
  'approverDeviceId',
  'approvedAt',
  'approvedCredential',
  'rootDelegationCertificate'
]);

const LINK_REQUEST_TTL_MS = 10 * 60 * 1000;
const LINK_REQUEST_PENDING_LIMIT = 16;

export function assertPendingLinkRequestCapacity(pendingCount) {
  if (!Number.isSafeInteger(pendingCount) || pendingCount < 0) {
    throw new TypeError('pending link request count must be a non-negative safe integer');
  }
  if (pendingCount >= LINK_REQUEST_PENDING_LIMIT) {
    throw createCodedError('E2EE_LINK_REQUEST_LIMIT', 'pending device link request limit reached');
  }
}

function toJsonColumn(value, label) {
  assertPlainObject(value, label);
  return isPostgres() ? value : JSON.stringify(value);
}


function fromJsonColumn(value, label) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value;
  }
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a JSON object`);
  }
  try {
    const parsed = JSON.parse(value);
    assertPlainObject(parsed, label);
    return parsed;
  } catch (error) {
    throw new Error(`${label} is invalid JSON: ${error.message}`);
  }
}

function requireIsoTimestamp(value, fieldName) {
  const normalized = requireString(value, fieldName);
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== normalized) {
    throw new Error(`${fieldName} must be a canonical ISO timestamp`);
  }
  return normalized;
}

function mapLinkRequestRow(row) {
  const requestingDevice = fromJsonColumn(row.requesting_device_payload, 'link request requestingDevice');
  return {
    requestId: String(row.request_id),
    userId: String(row.user_id),
    requestingDeviceId: String(row.requesting_device_id),
    requestingDevice: { ...requestingDevice },
    verifierHash: encodeBase64Url(row.verifier_hash),
    status: String(row.status),
    approvedByDeviceId: row.approved_by_device_id === null ? null : String(row.approved_by_device_id),
    approvalSignature: row.approval_signature === null ? null : encodeBase64Url(row.approval_signature),
    expiresAt: toIsoString(row.expires_at),
    createdAt: toIsoString(row.created_at),
    decidedAt: toIsoString(row.decided_at)
  };
}

export async function getDeviceState({ userId, serverProfileId, deviceId }) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedDeviceId = deviceId === null ? null : requireUuid(deviceId, 'deviceId');
  const transactionBuilder = db().transaction();
  const snapshotTransaction = isPostgres()
    ? transactionBuilder.setIsolationLevel('repeatable read')
    : transactionBuilder;

  return await snapshotTransaction.execute(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    const trustedDevices = await trx
      .selectFrom('e2ee_devices as device')
      .leftJoin('e2ee_user_identity_roots as root', (join) => join
        .onRef('root.user_id', '=', 'device.user_id')
        .on('root.server_profile_id', '=', normalizedServerProfileId)
        .on('root.is_active', '=', true))
      .selectAll('device')
      .select([
        'root.generation as user_identity_generation',
        'root.root_public_key as active_root_public_key'
      ])
      .where('device.user_id', '=', normalizedUserId)
      .where('device.trust_state', '=', E2EE_DEVICE_TRUST_STATE.TRUSTED)
      .orderBy('device.created_at', 'asc')
      .execute();
    const activeRoot = await trx
      .selectFrom('e2ee_user_identity_roots')
      .selectAll()
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .where('is_active', '=', true)
      .executeTakeFirst();
    const pendingLinkRequests = await trx
      .selectFrom('e2ee_device_link_requests')
      .selectAll()
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .where('status', '=', LINK_REQUEST_STATUS.PENDING)
      .where('expires_at', '>', new Date())
      .orderBy('created_at', 'asc')
      .execute();

    if (normalizedDeviceId !== null) {
      const deviceRow = await trx
        .selectFrom('e2ee_devices')
        .select(['device_id'])
        .where('device_id', '=', normalizedDeviceId)
        .where('user_id', '=', normalizedUserId)
        .where('trust_state', '=', E2EE_DEVICE_TRUST_STATE.TRUSTED)
        .executeTakeFirst();
      if (!deviceRow) {
        throw createCodedError('E2EE_DEVICE_NOT_TRUSTED', 'deviceId is not a trusted device for the authenticated user');
      }
    }

    return {
      serverProfileId: normalizedServerProfileId,
      activeUserIdentityRoot: activeRootResponse(activeRoot),
      trustedDevices: await Promise.all(trustedDevices.map(async row => ({ ...mapDeviceRow(row),
        rootDelegationCertificate: await readDelegationCertificateInTransaction(trx, { userId: normalizedUserId,
          device: row, credential: decodePublicDeviceCredential(row.public_credential), activeRoot })
      }))),
      pendingIdentityReplacement: await readPendingIdentityReplacementInTransaction(trx, { userId: normalizedUserId, serverProfileId: normalizedServerProfileId }),
      pendingLinkRequests: pendingLinkRequests.map(mapLinkRequestRow)
    };
  });
}

function requireFirstRegistrationCertificate(value) {
  const isPlainObject = (candidate) => Boolean(candidate) && typeof candidate === 'object' && !Array.isArray(candidate);
  if (!isPlainObject(value) || !isPlainObject(value.certificate) || typeof value.signature !== 'string' || value.signature === '') {
    throw createCodedError('E2EE_ROOT_DELEGATION_CERTIFICATE_INVALID', 'First registration requires a signed root delegation certificate');
  }
  return value;
}

export async function registerFirstDevice({ userId, serverProfileId, device, rootDelegationCertificate }) {
  requireFirstRegistrationCertificate(rootDelegationCertificate);
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');

  return await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    await lockIdentityCeremony(trx, normalizedUserId, normalizedServerProfileId);
    await requireNoPendingIdentityCeremony(trx, normalizedUserId, normalizedServerProfileId);
    const existingRoot = await lockE2eeRootAuthorityInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      allowMissing: true
    });
    const normalizedDevice = await normalizeDevicePayloadInTransaction(trx, device, {
      serverProfileId: normalizedServerProfileId,
      userId: normalizedUserId
    });
    assertSignedRootCertificateIds(rootDelegationCertificate);
    const certificate = rootDelegationCertificate.certificate;
    if (certificate.subjectDeviceId !== normalizedDevice.deviceId || certificate.subjectUserId !== normalizedUserId ||
      certificate.subjectDevicePublicKey !== normalizedDevice.identityPublicKey || certificate.depth !== 1 ||
      certificate.rootPublicKey !== normalizedDevice.credential.userIdentityPublicKey || certificate.rootGeneration !== normalizedDevice.credential.userIdentityGeneration) {
      throw new Error('First registration certificate does not match the retained root and device');
    }
    const refuse = (outcome) => ({ serverProfileId: normalizedServerProfileId, outcome, device: null });
    if (existingRoot && (String(existingRoot.root_public_key) !== normalizedDevice.credential.userIdentityPublicKey ||
      Number(existingRoot.generation) !== normalizedDevice.credential.userIdentityGeneration)) return refuse('root-mismatch');
    if (!existingRoot && normalizedDevice.credential.userIdentityGeneration !== 1) return refuse('root-mismatch');
    const existingDevice = await lockForUpdate(trx.selectFrom('e2ee_devices').selectAll()
      .where('device_id', '=', normalizedDevice.deviceId)).executeTakeFirst();
    if (existingDevice && (String(existingDevice.user_id) !== normalizedUserId ||
      existingDevice.trust_state !== E2EE_DEVICE_TRUST_STATE.TRUSTED ||
      encodeBase64Url(existingDevice.identity_public_key) !== normalizedDevice.identityPublicKey ||
      encodeBase64Url(existingDevice.hpke_public_key) !== normalizedDevice.hpkePublicKey ||
      encodeBase64Url(existingDevice.public_credential) !== normalizedDevice.publicCredential)) return refuse('device-not-registrable');
    if (existingDevice && !existingRoot) return refuse('root-mismatch');
    const existingTrustedDevicesQuery = trx
      .selectFrom('e2ee_devices')
      .select(['device_id'])
      .where('user_id', '=', normalizedUserId)
      .where('trust_state', '=', E2EE_DEVICE_TRUST_STATE.TRUSTED)
      .orderBy('device_id', 'asc');
    const existingTrustedDevices = await lockForUpdate(existingTrustedDevicesQuery).execute();
    const storeCertificate = async (root) => {
      const persisted = await readDelegationCertificateInTransaction(trx, {
        userId: normalizedUserId, device: existingDevice ?? insertedDevice,
        credential: normalizedDevice.credential, activeRoot: root
      });
      if (persisted) {
        if (!isDeepStrictEqual(persisted, rootDelegationCertificate)) {
          throw createCodedError('E2EE_ROOT_DELEGATION_CERTIFICATE_EXISTS', 'Registration certificate conflicts with persisted authority');
        }
        return;
      }
      await insertDelegationCertificateInTransaction(trx, {
        userId: normalizedUserId, expectedRootPublicKey: String(root.root_public_key), rootGeneration: Number(root.generation),
        signedCertificate: rootDelegationCertificate, certificateChain: []
      });
    };
    if (existingDevice) {
      await storeCertificate(existingRoot);
      return { serverProfileId: normalizedServerProfileId, outcome: 'registered', device: mapDeviceRow({
        ...existingDevice, active_root_public_key: existingRoot.root_public_key, user_identity_generation: existingRoot.generation
      }) };
    }
    if (existingTrustedDevices.some((row) => String(row.device_id) !== normalizedDevice.deviceId)) return refuse('roster-not-empty');
    const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [normalizedUserId] });
    await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'authority_mutation' });
    await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
    const insertedDevice = await trx
      .insertInto('e2ee_devices')
      .values({
        device_id: normalizedDevice.deviceId,
        user_id: normalizedUserId,
        device_label: normalizedDevice.deviceLabel,
        identity_public_key: normalizedDevice.identityPublicKeyBytes,
        hpke_public_key: normalizedDevice.hpkePublicKeyBytes,
        public_credential: normalizedDevice.publicCredentialBytes,
        device_fingerprint: normalizedDevice.deviceFingerprint,
        trust_state: E2EE_DEVICE_TRUST_STATE.TRUSTED,
        linked_by_device_id: null,
        linked_at: null,
        last_seen_at: new Date()
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const activeRoot = existingRoot ?? await trx
      .insertInto('e2ee_user_identity_roots')
      .values({
        user_id: normalizedUserId,
        server_profile_id: normalizedServerProfileId,
        root_public_key: normalizedDevice.credential.userIdentityPublicKey,
        generation: 1,
        is_active: true,
        activated_by_device_id: normalizedDevice.deviceId,
        root_state: 'active',
        replacement_id: null
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await storeCertificate(activeRoot);
    return { serverProfileId: normalizedServerProfileId, outcome: 'registered', device: mapDeviceRow({
      ...insertedDevice, active_root_public_key: activeRoot.root_public_key, user_identity_generation: activeRoot.generation
    }) };
  });
}

async function lockIdentityCeremony(trx, userId, serverProfileId) {
  if (isPostgres()) {
    const lockKey = `e2ee-identity-ceremony:${userId}:${serverProfileId}`;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx);
  }
}

async function requireNoPendingIdentityCeremony(trx, userId, serverProfileId) {
  const pending = await trx.selectFrom('e2ee_identity_replacement_intents').select('replacement_id')
    .where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId).where('status', '=', 'pending').executeTakeFirst();
  if (pending) throw createCodedError('E2EE_IDENTITY_CEREMONY_PENDING', 'An identity replacement is already in progress.');
}

export async function getDeviceLinkDecision({ userId, serverProfileId, requestingDeviceId }) {
  assertDevicePersistenceReady();
  userId = requireString(userId, 'userId');
  serverProfileId = requireString(serverProfileId, 'serverProfileId');
  requestingDeviceId = requireUuid(requestingDeviceId, 'requestingDeviceId');
  return await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, serverProfileId);
    const activeRoot = await lockE2eeRootAuthorityInTransaction(trx, { userId, serverProfileId, allowMissing: true });
    const request = await trx.selectFrom('e2ee_device_link_requests').selectAll()
      .where('user_id', '=', userId).where('server_profile_id', '=', serverProfileId)
      .where('requesting_device_id', '=', requestingDeviceId).orderBy('request_seq', 'desc').executeTakeFirst();
    return await readLinkRequestDecisionInTransaction(trx, { serverProfileId, userId, request, activeRoot })
      ?? linkRequestDecision(serverProfileId, 'pending', request);
  });
}

export async function createLinkRequest({ userId, serverProfileId, device, verifierHash }) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const verifierHashBytes = decodeBase64Url('verifierHash', verifierHash, { minBytes: 32, maxBytes: 32 });
  const expiresAt = new Date(Date.now() + LINK_REQUEST_TTL_MS);

  return await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    await lockIdentityCeremony(trx, normalizedUserId, normalizedServerProfileId);
    await requireNoPendingIdentityCeremony(trx, normalizedUserId, normalizedServerProfileId);
    const activeRoot = await lockE2eeRootAuthorityInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    const normalizedDevice = await normalizeDevicePayloadInTransaction(trx, device, {
      serverProfileId: normalizedServerProfileId,
      userId: normalizedUserId
    });
    const deviceRowsQuery = trx
      .selectFrom('e2ee_devices')
      .select(['device_id', 'user_id', 'trust_state', 'identity_public_key', 'hpke_public_key'])
      .where((eb) => eb.or([
        eb('user_id', '=', normalizedUserId),
        eb('device_id', '=', normalizedDevice.deviceId)
      ]))
      .orderBy('device_id', 'asc');
    const deviceRows = await lockForUpdate(deviceRowsQuery).execute();
    if (!deviceRows.some((row) =>
      String(row.user_id) === normalizedUserId &&
      String(row.trust_state) === E2EE_DEVICE_TRUST_STATE.TRUSTED
    )) {
      throw new Error('link request creation requires an existing trusted device');
    }
    const priorRequests = await trx.selectFrom('e2ee_device_link_requests').selectAll()
      .where('user_id', '=', normalizedUserId).where('server_profile_id', '=', normalizedServerProfileId)
      .where('requesting_device_id', '=', normalizedDevice.deviceId).orderBy('request_seq', 'desc').execute();
    for (const prior of priorRequests) {
      const payload = fromJsonColumn(prior.requesting_device_payload, 'requesting device payload');
      if (payload.identityPublicKey !== normalizedDevice.identityPublicKey || payload.hpkePublicKey !== normalizedDevice.hpkePublicKey) {
        throw createCodedError('E2EE_LINK_DEVICE_KEY_MISMATCH', 'This device ID was used with different keys.');
      }
    }
    if (priorRequests.length > 0) {
      const request = priorRequests[0];
      const decided = await readLinkRequestDecisionInTransaction(trx, {
        serverProfileId: normalizedServerProfileId, userId: normalizedUserId, request, activeRoot
      });
      if (!decided) return linkRequestDecision(normalizedServerProfileId, 'pending', request);
      if (decided.outcome === 'approved') return decided;
    }
    const registeredDevice = deviceRows.find((row) => String(row.device_id) === normalizedDevice.deviceId);
    if (registeredDevice) {
      if (String(registeredDevice.user_id) !== normalizedUserId ||
        encodeBase64Url(registeredDevice.identity_public_key) !== normalizedDevice.identityPublicKey ||
        encodeBase64Url(registeredDevice.hpke_public_key) !== normalizedDevice.hpkePublicKey) {
        throw createCodedError('E2EE_LINK_DEVICE_KEY_MISMATCH', 'This device ID was used with different keys.');
      }
      if (registeredDevice.trust_state !== E2EE_DEVICE_TRUST_STATE.REVOKED) {
        throw createCodedError('E2EE_LINK_DEVICE_ALREADY_REGISTERED', 'The requesting device is already registered.');
      }
    }
    const pendingRows = await lockForUpdate(trx
      .selectFrom('e2ee_device_link_requests')
      .select(['request_id'])
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId)
      .where('status', '=', LINK_REQUEST_STATUS.PENDING)
      .where('expires_at', '>', new Date())
      .orderBy('request_id', 'asc')).execute();
    assertPendingLinkRequestCapacity(pendingRows.length);
    const requestingDevicePayload = {
      deviceId: normalizedDevice.deviceId,
      deviceLabel: normalizedDevice.deviceLabel,
      identityPublicKey: normalizedDevice.identityPublicKey,
      hpkePublicKey: normalizedDevice.hpkePublicKey,
      publicCredential: normalizedDevice.publicCredential,
      ciphersuite: normalizedDevice.ciphersuite,
      protocolVersion: normalizedDevice.protocolVersion
    };
    const inserted = await trx
      .insertInto('e2ee_device_link_requests')
      .values({
        request_id: crypto.randomUUID(),
        request_seq: priorRequests.length === 0 ? 1 : Number(priorRequests[0].request_seq) + 1,
        user_id: normalizedUserId,
        server_profile_id: normalizedServerProfileId,
        requesting_device_id: normalizedDevice.deviceId,
        requesting_device_payload: toJsonColumn(requestingDevicePayload, 'requesting device payload'),
        verifier_hash: verifierHashBytes,
        status: LINK_REQUEST_STATUS.PENDING,
        approved_by_device_id: null,
        approval_signature: null,
        expires_at: expiresAt,
        decided_at: null
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return linkRequestDecision(normalizedServerProfileId, 'pending', inserted);
  });
}

function linkRequestDecision(serverProfileId, outcome, request, device = null) {
  return { serverProfileId, outcome, linkRequest: request ? mapLinkRequestRow(request) : null, device };
}

async function readLinkRequestDecisionInTransaction(trx, { serverProfileId, userId, request, activeRoot }) {
  if (!request) return linkRequestDecision(serverProfileId, 'not-found', null);
  if (request.status === LINK_REQUEST_STATUS.PENDING) {
    if (normalizeDate(request.expires_at, 'linkRequest.expiresAt').getTime() > Date.now()) return null;
    request = await trx.updateTable('e2ee_device_link_requests')
      .set({ status: LINK_REQUEST_STATUS.EXPIRED, decided_at: new Date() })
      .where('request_id', '=', request.request_id).returningAll().executeTakeFirstOrThrow();
  }
  if ([LINK_REQUEST_STATUS.REJECTED, LINK_REQUEST_STATUS.EXPIRED].includes(request.status)) {
    return linkRequestDecision(serverProfileId, request.status, request);
  }
  if (request.status !== LINK_REQUEST_STATUS.APPROVED) {
    throw new Error('link request has an unknown persisted status');
  }
  const unavailable = () => linkRequestDecision(serverProfileId, 'authority-unavailable', request);
  const device = await trx.selectFrom('e2ee_devices').selectAll()
    .where('user_id', '=', userId).where('device_id', '=', request.requesting_device_id).executeTakeFirst();
  if (!device || device.trust_state !== E2EE_DEVICE_TRUST_STATE.TRUSTED) return unavailable();
  const credential = decodePublicDeviceCredential(device.public_credential, 'linked device publicCredential');
  if (credential.serverProfileId !== serverProfileId || credential.userId !== userId ||
    credential.deviceId !== String(device.device_id) || credential.deviceIdentityPublicKey !== encodeBase64Url(device.identity_public_key)) {
    throw new Error('linked device credential does not match persisted authority');
  }
  const signedCertificate = await readDelegationCertificateInTransaction(trx, { userId, device, credential, activeRoot });
  if (!signedCertificate) throw createCodedError('E2EE_LINK_AUTHORITY_INCONSISTENT', 'The trusted linked device is missing its approval certificate.');
  await normalizeApprovedLinkedCredentialInTransaction(trx, encodeBase64Url(device.public_credential), {
    serverProfileId,
    userId,
    normalizedDevice: { deviceId: String(device.device_id), deviceLabel: String(device.device_label), identityPublicKey: encodeBase64Url(device.identity_public_key) },
    approverCredential: credential,
    activeRoot
  });
  return linkRequestDecision(serverProfileId, 'approved', request, {
    ...mapDeviceRow({ ...device, active_root_public_key: activeRoot.root_public_key, user_identity_generation: activeRoot.generation }),
    rootDelegationCertificate: signedCertificate
  });
}

export async function approveLinkRequest({
  userId,
  serverProfileId,
  requestId,
  approverDeviceId,
  approvedAt,
  approvedCredential,
  rootDelegationCertificate,
  approvalSignature
}) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedRequestId = requireUuid(requestId, 'requestId');
  const normalizedApproverDeviceId = requireUuid(approverDeviceId, 'approverDeviceId');
  const normalizedApprovedAt = requireIsoTimestamp(approvedAt, 'approvedAt');
  const normalizedApprovedCredential = requireString(approvedCredential, 'approvedCredential');
  decodePublicDeviceCredential(decodeBase64Url('approvedCredential', normalizedApprovedCredential), 'approvedCredential');
  assertSignedRootCertificateIds(rootDelegationCertificate);
  const normalizedRootDelegationCertificate = signedCertificatePayload(
    rootDelegationCertificate,
    'rootDelegationCertificate'
  );
  const approvalSignatureBytes = decodeBase64Url('approvalSignature', approvalSignature);
  const approvalPayload = {
    serverProfileId: normalizedServerProfileId,
    requestId: normalizedRequestId,
    approverDeviceId: normalizedApproverDeviceId,
    approvedAt: normalizedApprovedAt,
    approvedCredential: normalizedApprovedCredential,
    rootDelegationCertificate: normalizedRootDelegationCertificate
  };
  const approvalPayloadBytes = canonicalJsonBytes(
    approvalPayload,
    APPROVAL_PAYLOAD_FIELDS,
    'approval payload'
  );

  let authenticatedPendingRequest = null;
  try {
    return await runAuthorityWriteTransaction(async (trx) => {
      await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
      await lockIdentityCeremony(trx, normalizedUserId, normalizedServerProfileId);
      await requireNoPendingIdentityCeremony(trx, normalizedUserId, normalizedServerProfileId);
      const activeRoot = await lockE2eeRootAuthorityInTransaction(trx, {
        userId: normalizedUserId,
        serverProfileId: normalizedServerProfileId,
        allowMissing: true
      });
      const approverDevice = await requireEligibleE2eeDevice(trx, {
        userId: normalizedUserId,
        serverProfileId: normalizedServerProfileId,
        deviceId: normalizedApproverDeviceId,
        purpose: 'device link approval'
      });
      verifyEd25519Signature({
        publicKeyBytes: approverDevice.identity_public_key,
        payloadBytes: approvalPayloadBytes,
        signatureBytes: approvalSignatureBytes,
        label: 'device link approval'
      });
      const requestQuery = trx
        .selectFrom('e2ee_device_link_requests')
        .selectAll()
        .where('request_id', '=', normalizedRequestId)
        .where('user_id', '=', normalizedUserId)
        .where('server_profile_id', '=', normalizedServerProfileId);
      const request = await lockForUpdate(requestQuery).executeTakeFirst();
      const decided = await readLinkRequestDecisionInTransaction(trx, {
        serverProfileId: normalizedServerProfileId, userId: normalizedUserId, request, activeRoot
      });
      if (decided) return decided;
      authenticatedPendingRequest = mapLinkRequestRow(request);
      const normalizedDevice = await normalizeDevicePayloadInTransaction(
        trx,
        fromJsonColumn(request.requesting_device_payload, 'requesting device payload'),
        {
          serverProfileId: normalizedServerProfileId,
          userId: normalizedUserId
        }
      );
      if (
        String(normalizedRootDelegationCertificate.certificate.subjectDeviceId) !== normalizedDevice.deviceId ||
        String(normalizedRootDelegationCertificate.certificate.subjectDevicePublicKey) !== normalizedDevice.identityPublicKey
      ) {
        throw new Error('rootDelegationCertificate subject does not match the approved device');
      }
      const approverCredential = decodePublicDeviceCredential(
        approverDevice.public_credential,
        'approverDevice.publicCredential'
      );
      requireDeviceMatchesActiveRoot(activeRoot, {
        deviceRootPublicKey: approverCredential.userIdentityPublicKey,
        deviceRootGeneration: approverCredential.userIdentityGeneration,
        reason: 'approver device credential must preserve the active user identity root'
      });
      const approved = await normalizeApprovedLinkedCredentialInTransaction(
        trx,
        normalizedApprovedCredential,
        {
          serverProfileId: normalizedServerProfileId,
          userId: normalizedUserId,
          normalizedDevice,
          approverCredential,
          activeRoot
        }
      );
      requireDeviceMatchesActiveRoot(activeRoot, {
        deviceRootPublicKey: approved.credential.userIdentityPublicKey,
        deviceRootGeneration: approved.credential.userIdentityGeneration,
        reason: 'approved linked device credential must preserve the active user identity root'
      });
      const roomIds = await resolveUserAuthorityRoomIdsInTransaction(trx, { userIds: [normalizedUserId] });
      await cancelHeldRoomTurnsInTransaction(trx, { roomIds, reason: 'authority_mutation' });
      await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds });
      const existingDevice = await lockForUpdate(trx
        .selectFrom('e2ee_devices')
        .select(['device_id', 'user_id', 'trust_state', 'identity_public_key', 'hpke_public_key'])
        .where('device_id', '=', normalizedDevice.deviceId)).executeTakeFirst();
      let deviceRow;
      if (existingDevice) {
        if (String(existingDevice.user_id) !== normalizedUserId ||
          encodeBase64Url(existingDevice.identity_public_key) !== normalizedDevice.identityPublicKey ||
          encodeBase64Url(existingDevice.hpke_public_key) !== normalizedDevice.hpkePublicKey) {
          throw createCodedError('E2EE_LINK_DEVICE_KEY_MISMATCH', 'This device ID was used with different keys.');
        }
        if (existingDevice.trust_state !== E2EE_DEVICE_TRUST_STATE.REVOKED) {
          throw createCodedError('E2EE_LINK_DEVICE_ALREADY_REGISTERED', 'The requesting device is already registered.');
        }
        await recordDeviceTrustEpochChange(trx, {
          userId: normalizedUserId,
          deviceId: normalizedDevice.deviceId,
          requestedTrustState: E2EE_DEVICE_TRUST_STATE.TRUSTED,
          expectedTrustStates: [E2EE_DEVICE_TRUST_STATE.REVOKED],
          operationId: normalizedRequestId,
          reason: 'device-relinked'
        });
        deviceRow = await trx
          .updateTable('e2ee_devices')
          .set({
            device_label: normalizedDevice.deviceLabel,
            public_credential: approved.credentialBytes,
            linked_by_device_id: normalizedApproverDeviceId,
            linked_at: new Date(),
            last_seen_at: new Date()
          })
          .where('device_id', '=', normalizedDevice.deviceId)
          .returningAll()
          .executeTakeFirstOrThrow();
      } else {
        deviceRow = await trx
          .insertInto('e2ee_devices')
          .values({
            device_id: normalizedDevice.deviceId,
            user_id: normalizedUserId,
            device_label: normalizedDevice.deviceLabel,
            identity_public_key: normalizedDevice.identityPublicKeyBytes,
            hpke_public_key: normalizedDevice.hpkePublicKeyBytes,
            public_credential: approved.credentialBytes,
            device_fingerprint: normalizedDevice.deviceFingerprint,
            trust_state: E2EE_DEVICE_TRUST_STATE.TRUSTED,
            linked_by_device_id: normalizedApproverDeviceId,
            linked_at: new Date(),
            last_seen_at: new Date()
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      }
      const storedCertificate = await insertDelegationCertificateInTransaction(trx, {
        userId: normalizedUserId,
        expectedRootPublicKey: String(activeRoot.root_public_key),
        rootGeneration: Number(activeRoot.generation),
        signedCertificate: normalizedRootDelegationCertificate,
        certificateChain: approved.credential.issuerCertificateChain
      });
      const updatedRequest = await trx
        .updateTable('e2ee_device_link_requests')
        .set({
          status: LINK_REQUEST_STATUS.APPROVED,
          approved_by_device_id: normalizedApproverDeviceId,
          approval_signature: approvalSignatureBytes,
          decided_at: new Date(normalizedApprovedAt)
        })
        .where('request_id', '=', normalizedRequestId)
        .returningAll()
        .executeTakeFirstOrThrow();
      return linkRequestDecision(normalizedServerProfileId, 'approved', updatedRequest, {
        ...mapDeviceRow({
          ...deviceRow,
          active_root_public_key: activeRoot.root_public_key,
          user_identity_generation: activeRoot.generation
        }),
        rootDelegationCertificate: storedCertificate.signedCertificate
      });
    });
  } catch (error) {
    const outcome = rootDelegationRefusalForError(error);
    if (outcome === null || authenticatedPendingRequest === null) throw error;
    return { serverProfileId: normalizedServerProfileId, outcome, linkRequest: authenticatedPendingRequest, device: null };
  }
}

export async function rejectLinkRequest({ userId, serverProfileId, requestId, rejectorDeviceId }) {
  assertDevicePersistenceReady();
  const normalizedUserId = requireString(userId, 'userId');
  const normalizedServerProfileId = requireString(serverProfileId, 'serverProfileId');
  const normalizedRequestId = requireUuid(requestId, 'requestId');
  const normalizedRejectorDeviceId = requireUuid(rejectorDeviceId, 'rejectorDeviceId');

  return await runAuthorityWriteTransaction(async (trx) => {
    await requireServerProfileIdMatchesInTransaction(trx, normalizedServerProfileId);
    const activeRoot = await lockE2eeRootAuthorityInTransaction(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      allowMissing: true
    });
    await requireEligibleE2eeDevice(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      deviceId: normalizedRejectorDeviceId,
      purpose: 'device link rejection'
    });
    const requestQuery = trx
      .selectFrom('e2ee_device_link_requests')
      .selectAll()
      .where('request_id', '=', normalizedRequestId)
      .where('user_id', '=', normalizedUserId)
      .where('server_profile_id', '=', normalizedServerProfileId);
    const request = await lockForUpdate(requestQuery).executeTakeFirst();
    const decided = await readLinkRequestDecisionInTransaction(trx, {
      serverProfileId: normalizedServerProfileId, userId: normalizedUserId, request, activeRoot
    });
    if (decided) return decided;
    const updatedRequest = await trx
      .updateTable('e2ee_device_link_requests')
      .set({ status: LINK_REQUEST_STATUS.REJECTED, decided_at: new Date() })
      .where('request_id', '=', normalizedRequestId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return linkRequestDecision(normalizedServerProfileId, 'rejected', updatedRequest);
  });
}

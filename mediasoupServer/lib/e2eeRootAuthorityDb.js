import { settleHistoryTransfersForUntrustedDevicesInTransaction } from './e2eeDelivery/historyTransfer.js';
import { parseUuidId, parseBetterAuthId, parseServerProfileId } from '../../shared/idFamilyContract.mjs';
import { assertSignedRootCertificateIds, assertSignedRootRevocationIds, assertSignedEscrowEnrollmentIds } from '../../shared/e2eeIdentityIdContract.mjs';
import { rootDelegationValidityRefusal } from '../../shared/e2eeRootDelegationValidityContract.mjs';
import crypto from 'crypto';
import { createRequire } from 'module';
import { sql } from 'kysely';
import { db, isPostgres, isSqlite, normalizeSqliteWriteRecord } from './kyselyDb.js';
import { isoTimestamp } from './serverDateTime.js';
import {
  lockE2eeRootAuthorityInTransaction,
  mapDeviceRow,
  requireEligibleE2eeDevice
} from './e2eeDeviceCredentialDb.js';
import { getServerProfileId, getServerProfileIdInTransaction } from './e2eeServerProfileDb.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';
import { recordDeviceTrustEpochChange } from './privateRoomMembership/membershipEffects.js';
import { lockRecoveryOpaqueAdmission } from './e2eeRecovery/opaqueOperations.js';
import { lockStartedRecoveryKeyReplacement, stageRecoveryKeyEscrow } from './e2eeRecovery/keyReplacement.js';

const require = createRequire(import.meta.url);
const rootSigningWasm = require('./e2ee/wasm/speakeasy_e2ee_mls.js');

export const ROOT_ESCROW_KDF_PROFILE = 'root-escrow-argon2id-hkdf-v1-m65536-t3-p4';

// Bound each encoded field to the size of a sealed root escrow envelope.
export const ROOT_ESCROW_SALT_MAX_LENGTH = 43;
export const ROOT_ESCROW_NONCE_MAX_LENGTH = 16;
export const ROOT_ESCROW_CIPHERTEXT_MAX_LENGTH = 512;

function assertRootAuthorityPersistenceReady() {
  if (!isPostgres() && !isSqlite()) {
    throw createCodedError(
      'E2EE_ROOT_AUTHORITY_PERSISTENCE_UNAVAILABLE',
      'E2EE root authority persistence requires DB_TYPE=postgres or DB_TYPE=sqlite'
    );
  }
}

function lockForUpdate(query) {
  return isPostgres() ? query.forUpdate() : query;
}

function sqliteRecord(record) {
  return normalizeSqliteWriteRecord(record, isSqlite());
}

function dbBool(value) {
  return isSqlite() ? (value ? 1 : 0) : value;
}

function dbJson(value) {
  const serialized = JSON.stringify(value);
  return isPostgres() ? sql`${serialized}::jsonb` : serialized;
}

function createCodedError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function requireString(value, fieldName) {
  if (typeof value !== 'string') {
    throw createCodedError('E2EE_ROOT_AUTHORITY_INVALID_INPUT', `${fieldName} is required`);
  }
  const normalized = value;
  if (!normalized) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_INVALID_INPUT', `${fieldName} is required`);
  }
  return normalized;
}

function requireSafeInteger(value, fieldName, { min = 1 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_INVALID_INPUT', `${fieldName} must be a safe integer`);
  }
  return value;
}

function requirePlainObject(value, fieldName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_INVALID_INPUT', `${fieldName} must be an object`);
  }
  return value;
}

function requireArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_INVALID_INPUT', `${fieldName} must be an array`);
  }
  return value;
}

function parseJsonColumn(value, fieldName) {
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    return value;
  }
  try {
    return JSON.parse(String(value));
  } catch (error) {
    throw createCodedError(
      'E2EE_ROOT_AUTHORITY_CORRUPT_RECORD',
      `${fieldName} is not valid JSON`,
      { cause: error }
    );
  }
}

function toIsoString(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return isoTimestamp(value, 'timestamp');
}

function nowIsoMillis() {
  return new Date().toISOString();
}

function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64url');
}

function signedCertificatePayload(signedCertificate) {
  assertSignedRootCertificateIds(signedCertificate);
  const normalized = requirePlainObject(signedCertificate, 'signedCertificate');
  const certificate = requirePlainObject(normalized.certificate, 'signedCertificate.certificate');
  requireString(normalized.signature, 'signedCertificate.signature');
  return { certificate, signature: normalized.signature };
}

function signedRevocationPayload(signedRevocation) {
  assertSignedRootRevocationIds(signedRevocation);
  const normalized = requirePlainObject(signedRevocation, 'signedRevocation');
  const revocation = requirePlainObject(normalized.revocation, 'signedRevocation.revocation');
  requireString(normalized.signature, 'signedRevocation.signature');
  return { revocation, signature: normalized.signature };
}

function signedEscrowEnrollmentPayload(signedEnrollment) {
  assertSignedEscrowEnrollmentIds(signedEnrollment);
  const normalized = requirePlainObject(signedEnrollment, 'signedEnrollment');
  const enrollment = requirePlainObject(normalized.enrollment, 'signedEnrollment.enrollment');
  requireString(normalized.signature, 'signedEnrollment.signature');
  return { enrollment, signature: normalized.signature };
}

function mapIdentityRootRow(row) {
  if (!row) {
    return null;
  }
  return {
    userId: String(row.user_id),
    serverProfileId: String(row.server_profile_id),
    rootPublicKey: String(row.root_public_key),
    generation: Number(row.generation),
    activatedByDeviceId: String(row.activated_by_device_id),
    activatedAt: toIsoString(row.activated_at),
    createdAt: toIsoString(row.created_at),
    rootState: String(row.root_state ?? (row.is_active ? 'active' : 'retired')),
    rotationReason: row.rotation_reason === null || row.rotation_reason === undefined ? null : String(row.rotation_reason),
    retiredAt: toIsoString(row.retired_at),
    compromised: row.compromised === true || row.compromised === 1,
    escrowBlobId: row.escrow_blob_id === null || row.escrow_blob_id === undefined ? null : String(row.escrow_blob_id)
  };
}

function mapCertificateRow(row) {
  const certificate = parseJsonColumn(row.certificate_json, 'e2ee_root_delegation_certificates.certificate_json');
  const revocation = row.revocation_json === null || row.revocation_json === undefined
    ? null
    : parseJsonColumn(row.revocation_json, 'e2ee_root_delegation_certificates.revocation_json');
  return {
    certificateHash: String(row.certificate_hash),
    userId: String(row.user_id),
    rootGeneration: Number(row.root_generation),
    subjectDeviceId: String(row.subject_device_id),
    subjectDevicePublicKey: String(row.subject_device_public_key),
    issuerDeviceId: row.issuer_device_id === null ? null : String(row.issuer_device_id),
    issuerCertificateHash: row.issuer_certificate_hash === null ? null : String(row.issuer_certificate_hash),
    capabilities: parseJsonColumn(row.capabilities, 'e2ee_root_delegation_certificates.capabilities'),
    canDelegate: row.can_delegate === true || row.can_delegate === 1,
    depth: Number(row.depth),
    signedCertificate: certificate,
    issuedAt: String(row.issued_at),
    revokedAt: toIsoString(row.revoked_at),
    revocation,
    createdAt: toIsoString(row.created_at)
  };
}

function mapEscrowRow(row) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    rootGeneration: Number(row.root_generation),
    kdfProfile: String(row.kdf_profile),
    envelope: parseJsonColumn(row.envelope_json, 'e2ee_root_escrow_blobs.envelope_json'),
    createdAt: toIsoString(row.created_at),
    rotatedOutAt: toIsoString(row.rotated_out_at)
  };
}

async function requireServerProfileIdMatches(serverProfileId) {
  const normalized = parseServerProfileId(serverProfileId, 'serverProfileId');
  const actual = await getServerProfileId();
  if (normalized !== actual) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_SERVER_PROFILE_MISMATCH', 'serverProfileId does not match this server');
  }
  return normalized;
}

async function readActiveIdentityRoot(trx, { userId, serverProfileId }) {
  return await trx
    .selectFrom('e2ee_user_identity_roots')
    .selectAll()
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId)
    .where('is_active', '=', true)
    .executeTakeFirst();
}

async function requireActiveIdentityRoot(trx, { userId, serverProfileId }) {
  const root = await lockE2eeRootAuthorityInTransaction(trx, {
    userId,
    serverProfileId,
    allowMissing: true
  });
  if (!root) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_ACTIVE_ROOT_NOT_FOUND', 'active E2EE user identity root was not found');
  }
  return root;
}

async function revokedCertificates(trx, { userId, rootGeneration }) {
  const rows = await trx
    .selectFrom('e2ee_root_delegation_certificates')
    .select(['certificate_hash', 'revoked_at'])
    .where('user_id', '=', userId)
    .where('root_generation', '=', rootGeneration)
    .where('revoked_at', 'is not', null)
    .execute();
  return rows.map((row) => ({ certificateHash: String(row.certificate_hash), revokedAt: isoTimestamp(row.revoked_at) }));
}

async function revokedDeviceIds(trx, { userId }) {
  const rows = await trx
    .selectFrom('e2ee_devices')
    .select(['device_id'])
    .where('user_id', '=', userId)
    .where('trust_state', '=', 'revoked')
    .execute();
  return rows.map((row) => String(row.device_id));
}

async function requireSubjectDevice(trx, { userId, subjectDeviceId, subjectDevicePublicKey }) {
  const row = await trx
    .selectFrom('e2ee_devices')
    .select(['device_id', 'identity_public_key', 'trust_state'])
    .where('user_id', '=', userId)
    .where('device_id', '=', subjectDeviceId)
    .executeTakeFirst();
  if (!row) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_SUBJECT_DEVICE_NOT_FOUND', 'delegation certificate subject device does not belong to the user');
  }
  if (encodeBase64Url(row.identity_public_key) !== subjectDevicePublicKey) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_SUBJECT_DEVICE_KEY_MISMATCH', 'delegation certificate subject key does not match the device identity key');
  }
  return row;
}

function callRootWasm(methodName, payload, errorCode) {
  const method = rootSigningWasm?.[methodName];
  if (typeof method !== 'function') {
    throw createCodedError('E2EE_ROOT_AUTHORITY_WASM_UNAVAILABLE', `root signing WASM method is unavailable: ${methodName}`);
  }
  try {
    return method(payload);
  } catch (error) {
    throw createCodedError(
      typeof error?.code === 'string' && error.code ? error.code : errorCode,
      typeof error?.message === 'string' && error.message ? error.message : 'root signing verification failed',
      { cause: error }
    );
  }
}

function canonicalizeCertificateHash(signedCertificate) {
  return requireString(
    callRootWasm('canonicalizeRootDelegationCertificate', {
      certificate: signedCertificate.certificate
    }, 'E2EE_ROOT_DELEGATION_CERTIFICATE_INVALID').canonicalHash,
    'canonicalHash'
  );
}

function verifyDelegationChain({
  payloadSignerDevicePublicKey,
  certificateChain,
  expectedRootPublicKey,
  requiredCapability,
  now,
  revokedCertificates,
  revokedDeviceIds,
  subjectIssuedAt = null
}) {
  return callRootWasm('verifyRootDelegationChain', {
    payloadSignerDevicePublicKey,
    certificateChain,
    expectedRootPublicKey,
    requiredCapability,
    now,
    revokedCertificates,
    revokedDeviceIds,
    subjectIssuedAt
  }, 'E2EE_ROOT_DELEGATION_CHAIN_INVALID');
}

function verifyRevocation({ revocation, signature, signerPublicKey }) {
  return callRootWasm('verifyRootRevocation', {
    revocation,
    signature,
    signerPublicKey
  }, 'E2EE_ROOT_REVOCATION_INVALID');
}

function verifyEscrowEnrollment({ enrollment, signature, rootPublicKey }) {
  return callRootWasm('verifyRootEscrowEnrollment', {
    enrollment,
    signature,
    rootPublicKey
  }, 'E2EE_ROOT_ESCROW_ENROLLMENT_INVALID');
}

function escrowEnvelopeCanonicalHash(envelope) {
  return requireString(
    callRootWasm('canonicalizeRootEscrowEnvelope', {
      envelope
    }, 'E2EE_ROOT_ESCROW_ENROLLMENT_INVALID').canonicalHash,
    'canonicalHash'
  );
}

function assertEscrowEnrollmentBinding({ enrollment, userId, serverProfileId, activeRoot, envelope }) {
  parseUuidId(enrollment.enrollingDeviceId, 'signedEnrollment.enrollment.enrollingDeviceId');
  const matches = enrollment.userId === userId
    && enrollment.serverProfileId === serverProfileId
    && Number(enrollment.rootGeneration) === Number(activeRoot.generation)
    && enrollment.rootPublicKey === String(activeRoot.root_public_key)
    && enrollment.envelopeCanonicalHash === escrowEnvelopeCanonicalHash(envelope);
  if (!matches) {
    throw createCodedError(
      'E2EE_ROOT_ESCROW_ENROLLMENT_BINDING_MISMATCH',
      'root escrow enrollment is not bound to this user, server profile, active root generation, root key and envelope'
    );
  }
}

function requireBoundedString(value, fieldName, maxLength) {
  const normalized = requireString(value, fieldName);
  if (normalized.length > maxLength) {
    throw createCodedError(
      'E2EE_ROOT_ESCROW_ENVELOPE_TOO_LARGE',
      `${fieldName} must be at most ${maxLength} characters`
    );
  }
  return normalized;
}

export function validateEscrowEnvelope(envelope) {
  const normalized = requirePlainObject(envelope, 'envelope');
  const kind = requireString(normalized.kind, 'envelope.kind');
  if (kind !== 'root_user_signing_key_escrow_v1') {
    throw createCodedError('E2EE_ROOT_ESCROW_INVALID_KIND', 'root escrow envelope kind is not supported');
  }
  const kdfProfile = requireString(normalized.kdfProfile, 'envelope.kdfProfile');
  if (kdfProfile !== ROOT_ESCROW_KDF_PROFILE) {
    throw createCodedError('E2EE_ROOT_ESCROW_KDF_PROFILE_MISMATCH', 'root escrow KDF profile is not supported');
  }
  return {
    kind,
    kdfProfile,
    salt: requireBoundedString(normalized.salt, 'envelope.salt', ROOT_ESCROW_SALT_MAX_LENGTH),
    nonce: requireBoundedString(normalized.nonce, 'envelope.nonce', ROOT_ESCROW_NONCE_MAX_LENGTH),
    ciphertext: requireBoundedString(normalized.ciphertext, 'envelope.ciphertext', ROOT_ESCROW_CIPHERTEXT_MAX_LENGTH)
  };
}

export async function getActiveRootRow({ userId, serverProfileId }) {
  assertRootAuthorityPersistenceReady();
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedServerProfileId = await requireServerProfileIdMatches(serverProfileId);
  const root = await readActiveIdentityRoot(db(), {
    userId: normalizedUserId,
    serverProfileId: normalizedServerProfileId
  });
  return mapIdentityRootRow(root);
}

export async function listCertificatesForUser({ userId, rootGeneration = null }) {
  assertRootAuthorityPersistenceReady();
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  let query = db()
    .selectFrom('e2ee_root_delegation_certificates')
    .selectAll()
    .where('user_id', '=', normalizedUserId)
    .orderBy('root_generation', 'asc')
    .orderBy('created_at', 'asc');
  if (rootGeneration !== null && rootGeneration !== undefined) {
    query = query.where('root_generation', '=', requireSafeInteger(rootGeneration, 'rootGeneration'));
  }
  const rows = await query.execute();
  return rows.map(mapCertificateRow);
}

async function validateDelegationCertificateInTransaction(trx, {
  userId,
  expectedRootPublicKey,
  rootGeneration,
  signedCertificate,
  certificateChain,
  allowRetired = false
}) {
  const normalizedSignedCertificate = signedCertificatePayload(signedCertificate);
  const issuerChain = requireArray(certificateChain, 'certificateChain').map((entry) =>
    signedCertificatePayload(entry)
  );
  const certificate = normalizedSignedCertificate.certificate;
  if (String(certificate.subjectUserId) !== userId) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_SUBJECT_USER_MISMATCH', 'delegation certificate subject user does not match the authenticated user');
  }
  const certificateRootGeneration = requireSafeInteger(Number(certificate.rootGeneration), 'certificate.rootGeneration');
  const subjectDeviceId = parseUuidId(certificate.subjectDeviceId, 'certificate.subjectDeviceId');
  const subjectDevicePublicKey = requireString(certificate.subjectDevicePublicKey, 'certificate.subjectDevicePublicKey');
  const capabilities = requireArray(certificate.capabilities, 'certificate.capabilities').map((capability) =>
    requireString(capability, 'certificate.capabilities[]')
  );
  const certificateHash = canonicalizeCertificateHash(normalizedSignedCertificate);
  if (
    String(certificate.rootPublicKey) !== expectedRootPublicKey ||
    certificateRootGeneration !== rootGeneration
  ) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_ACTIVE_ROOT_MISMATCH', 'delegation certificate does not match the active identity root');
  }
  const subjectDevice = await requireSubjectDevice(trx, {
    userId,
    subjectDeviceId,
    subjectDevicePublicKey
  });
  if (!allowRetired && ['revoked', 'revocation_pending'].includes(subjectDevice.trust_state)) {
    throw createCodedError('E2EE_DEVICE_NOT_TRUSTED', 'A revoked device cannot receive a new delegation certificate');
  }
  if (Number(certificate.depth) === 1 && issuerChain.length !== 0) {
    throw createCodedError('E2EE_ROOT_DELEGATION_CHAIN_INVALID', 'depth-1 delegation certificate must not include an issuer chain');
  }
  let issuer = null;
  if (Number(certificate.depth) === 2) {
    if (issuerChain.length !== 1) {
      throw createCodedError('E2EE_ROOT_DELEGATION_CHAIN_INVALID', 'depth-2 delegation certificate requires exactly one issuer certificate');
    }
    const issuerHash = requireString(certificate.issuerCertificateHash, 'certificate.issuerCertificateHash');
    issuer = await trx
      .selectFrom('e2ee_root_delegation_certificates')
      .selectAll()
      .where('certificate_hash', '=', issuerHash)
      .where('user_id', '=', userId)
      .where('root_generation', '=', rootGeneration)
      .executeTakeFirst();
    if ((!issuer || issuer.revoked_at !== null) && !allowRetired) {
      throw createCodedError('E2EE_ROOT_AUTHORITY_ISSUER_CERTIFICATE_NOT_FOUND', 'depth-2 delegation issuer certificate was not found');
    }
  }
  if (issuer && !allowRetired) {
    await requireEligibleE2eeDevice(trx, { userId, serverProfileId: await getServerProfileIdInTransaction(trx), deviceId: String(issuer.subject_device_id), purpose: 'new delegation certificate issuer' });
  }
  const revokedHashes = await revokedCertificates(trx, {
    userId,
    rootGeneration
  });
  const revokedDevices = await revokedDeviceIds(trx, { userId });
  // Each delegated capability must be present throughout the issuer chain.
  for (const capability of capabilities) {
    verifyDelegationChain({
      payloadSignerDevicePublicKey: subjectDevicePublicKey,
      certificateChain: [...issuerChain, normalizedSignedCertificate],
      expectedRootPublicKey,
      requiredCapability: capability,
      now: allowRetired ? certificate.issuedAt : nowIsoMillis(),
      revokedCertificates: allowRetired ? [] : revokedHashes,
      revokedDeviceIds: allowRetired ? [] : revokedDevices
    });
  }
  if (allowRetired) {
    const chain = [...issuerChain, normalizedSignedCertificate];
    const now = nowIsoMillis();
    if (chain.some((entry) => rootDelegationValidityRefusal(entry.certificate, now) !== null)) return null;
    try {
      for (const capability of capabilities) {
        verifyDelegationChain({ payloadSignerDevicePublicKey: subjectDevicePublicKey, certificateChain: chain,
          expectedRootPublicKey, requiredCapability: capability, now, revokedCertificates: revokedHashes,
          revokedDeviceIds: revokedDevices });
      }
    } catch (error) {
      if (error.code === 'root_signing_certificate_revoked' || error.code === 'root_signing_device_revoked') return null;
      throw error;
    }
  }

  return { normalizedSignedCertificate, certificate, certificateHash, subjectDeviceId, subjectDevicePublicKey, capabilities };
}

export async function insertDelegationCertificateInTransaction(trx, {
  userId, expectedRootPublicKey, rootGeneration, signedCertificate, certificateChain
}) {
  const { normalizedSignedCertificate, certificate, certificateHash, subjectDeviceId, subjectDevicePublicKey, capabilities } =
    await validateDelegationCertificateInTransaction(trx, {
      userId, expectedRootPublicKey, rootGeneration, signedCertificate, certificateChain
    });
  const existing = await trx
    .selectFrom('e2ee_root_delegation_certificates')
    .select(['certificate_hash', 'revoked_at'])
    .where('certificate_hash', '=', certificateHash)
    .executeTakeFirst();
  if (existing) {
    throw createCodedError('E2EE_ROOT_DELEGATION_CERTIFICATE_EXISTS', 'delegation certificate already exists');
  }
  // The partial unique index permits one unrevoked certificate per user, generation and subject device.
  const subjectCertificate = await trx
    .selectFrom('e2ee_root_delegation_certificates')
    .select(['certificate_hash', 'revoked_at'])
    .where('user_id', '=', userId)
    .where('root_generation', '=', rootGeneration)
    .where('subject_device_id', '=', subjectDeviceId)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  if (subjectCertificate) {
    throw createCodedError(
      'E2EE_ROOT_DELEGATION_SUBJECT_CERTIFICATE_EXISTS',
      'delegation certificate subject device already holds an unrevoked certificate for this root generation'
    );
  }
  const row = await trx
    .insertInto('e2ee_root_delegation_certificates')
    .values(sqliteRecord({
      certificate_hash: certificateHash,
      user_id: userId,
      root_generation: rootGeneration,
      subject_device_id: subjectDeviceId,
      subject_device_public_key: subjectDevicePublicKey,
      issuer_device_id: certificate.issuerDeviceId === null ? null : parseUuidId(certificate.issuerDeviceId, 'certificate.issuerDeviceId'),
      issuer_certificate_hash: certificate.issuerCertificateHash === null ? null : requireString(certificate.issuerCertificateHash, 'certificate.issuerCertificateHash'),
      capabilities: dbJson(capabilities),
      can_delegate: dbBool(Boolean(certificate.canDelegate)),
      depth: requireSafeInteger(Number(certificate.depth), 'certificate.depth'),
      certificate_json: JSON.stringify(normalizedSignedCertificate),
      issued_at: requireString(certificate.issuedAt, 'certificate.issuedAt')
    }))
    .returningAll()
    .executeTakeFirstOrThrow();
  return mapCertificateRow(row);
}

export async function readDelegationCertificateInTransaction(trx, {
  userId, device, credential, activeRoot
}) {
  if (!activeRoot || String(activeRoot.root_public_key) !== credential.userIdentityPublicKey ||
    Number(activeRoot.generation) !== credential.userIdentityGeneration) {
    return null;
  }
  const rows = await trx.selectFrom('e2ee_root_delegation_certificates').selectAll()
    .where('user_id', '=', userId)
    .where('subject_device_id', '=', String(device.device_id))
    .where('root_generation', '=', credential.userIdentityGeneration)
    .where('revoked_at', 'is', null)
    .execute();
  if (rows.length > 1) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_CORRUPT_RECORD', 'multiple live certificates for the linked device');
  }
  if (rows.length === 0) return null;
  const stored = mapCertificateRow(rows[0]);
  if (stored.subjectDevicePublicKey !== encodeBase64Url(device.identity_public_key) ||
    stored.subjectDeviceId !== credential.deviceId || credential.userId !== userId) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_CORRUPT_RECORD', 'linked device certificate does not match its persisted credential');
  }
  const validated = await validateDelegationCertificateInTransaction(trx, {
    userId,
    expectedRootPublicKey: String(activeRoot.root_public_key),
    rootGeneration: Number(activeRoot.generation),
    signedCertificate: stored.signedCertificate,
    certificateChain: credential.issuerCertificateChain,
    allowRetired: true
  });
  if (validated && (validated.certificateHash !== stored.certificateHash ||
    validated.subjectDeviceId !== String(device.device_id) || validated.subjectDevicePublicKey !== encodeBase64Url(device.identity_public_key))) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_CORRUPT_RECORD', 'linked device certificate hash does not match its persisted bytes');
  }
  return validated ? stored.signedCertificate : null;
}

export async function storeDelegationCertificate({
  userId,
  serverProfileId,
  signedCertificate,
  certificateChain
}) {
  assertRootAuthorityPersistenceReady();
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedServerProfileId = await requireServerProfileIdMatches(serverProfileId);

  const stored = await runAuthorityWriteTransaction(async (trx) => {
    const activeRoot = await requireActiveIdentityRoot(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    return await insertDelegationCertificateInTransaction(trx, {
      userId: normalizedUserId,
      expectedRootPublicKey: String(activeRoot.root_public_key),
      rootGeneration: Number(activeRoot.generation),
      signedCertificate,
      certificateChain
    });
  });

  return {
    serverProfileId: normalizedServerProfileId,
    userId: normalizedUserId,
    certificate: stored
  };
}

export async function revokeDelegationCertificate({
  userId,
  serverProfileId,
  signedRevocation,
  signerPublicKey,
  signerCertificateChain
}) {
  assertRootAuthorityPersistenceReady();
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedServerProfileId = await requireServerProfileIdMatches(serverProfileId);
  const normalizedSignedRevocation = signedRevocationPayload(signedRevocation);
  const normalizedSignerPublicKey = requireString(signerPublicKey, 'signerPublicKey');
  const normalizedSignerChain = requireArray(signerCertificateChain, 'signerCertificateChain').map((entry) =>
    signedCertificatePayload(entry)
  );
  const revocation = normalizedSignedRevocation.revocation;
  const rootGeneration = requireSafeInteger(Number(revocation.rootGeneration), 'revocation.rootGeneration');
  const targetCertificateHash = requireString(revocation.targetCertificateHash, 'revocation.targetCertificateHash');
  parseUuidId(revocation.targetDeviceId, 'revocation.targetDeviceId');

  const result = await runAuthorityWriteTransaction(async (trx) => {
    const activeRoot = await requireActiveIdentityRoot(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    if (Number(activeRoot.generation) !== rootGeneration) {
      throw createCodedError('E2EE_ROOT_AUTHORITY_ACTIVE_ROOT_MISMATCH', 'revocation does not target the active identity root generation');
    }
    const target = await trx
      .selectFrom('e2ee_root_delegation_certificates')
      .selectAll()
      .where('certificate_hash', '=', targetCertificateHash)
      .where('user_id', '=', normalizedUserId)
      .where('root_generation', '=', rootGeneration)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!target) {
      throw createCodedError('E2EE_ROOT_DELEGATION_CERTIFICATE_NOT_FOUND', 'delegation certificate was not found');
    }
    if (String(target.subject_device_id) !== String(revocation.targetDeviceId)) {
      throw createCodedError('E2EE_ROOT_REVOCATION_TARGET_MISMATCH', 'revocation target device does not match the target certificate');
    }
    if (target.revoked_at !== null) {
      throw createCodedError('E2EE_ROOT_DELEGATION_CERTIFICATE_REVOKED', 'delegation certificate is already revoked');
    }
    if (normalizedSignerChain.length === 0) {
      if (normalizedSignerPublicKey !== String(activeRoot.root_public_key)) {
        throw createCodedError('E2EE_ROOT_REVOCATION_SIGNER_MISMATCH', 'root-signed revocation must use the active root public key');
      }
    } else {
      verifyDelegationChain({
        payloadSignerDevicePublicKey: normalizedSignerPublicKey,
        certificateChain: normalizedSignerChain,
        expectedRootPublicKey: String(activeRoot.root_public_key),
        requiredCapability: 'device-link-approval',
        now: nowIsoMillis(),
        revokedCertificates: await revokedCertificates(trx, {
          userId: normalizedUserId,
          rootGeneration
        }),
        revokedDeviceIds: await revokedDeviceIds(trx, { userId: normalizedUserId })
      });
    }
    verifyRevocation({
      revocation,
      signature: normalizedSignedRevocation.signature,
      signerPublicKey: normalizedSignerPublicKey
    });
    const deviceTrust = await trx.selectFrom('e2ee_devices').select('trust_state')
      .where('device_id', '=', String(target.subject_device_id)).where('user_id', '=', normalizedUserId).executeTakeFirstOrThrow();
    if (String(deviceTrust.trust_state) !== 'trusted') {
      throw createCodedError('E2EE_ROOT_REVOCATION_TARGET_NOT_TRUSTED', 'revocation target device is not trusted');
    }
    const revokedAt = new Date();
    const row = await trx
      .updateTable('e2ee_root_delegation_certificates')
      .set({
        revoked_at: revokedAt,
        revocation_json: JSON.stringify(normalizedSignedRevocation)
      })
      .where('certificate_hash', '=', targetCertificateHash)
      .where('revoked_at', 'is', null)
      .returningAll()
      .executeTakeFirstOrThrow();
    const change = await recordDeviceTrustEpochChange(trx, {
      userId: normalizedUserId,
      deviceId: String(target.subject_device_id),
      requestedTrustState: 'revoked',
      expectedTrustStates: ['trusted'],
      operationId: targetCertificateHash,
      reason: 'device-certificate-revoked'
    });
    if (change === null) {
      throw createCodedError('E2EE_ROOT_REVOCATION_TARGET_NOT_TRUSTED', 'revocation target device is not trusted');
    }
    await trx
      .deleteFrom('e2ee_device_mailbox')
      .where('user_id', '=', normalizedUserId)
      .where('device_id', '=', String(target.subject_device_id))
      .execute();
    const historyTransferSettlements = await settleHistoryTransfersForUntrustedDevicesInTransaction(trx, { deviceIds: [String(target.subject_device_id)] });
    const deviceRow = await trx
      .selectFrom('e2ee_devices as device')
      .innerJoin('e2ee_user_identity_roots as root', (join) => join
        .onRef('root.user_id', '=', 'device.user_id')
        .on('root.server_profile_id', '=', normalizedServerProfileId)
        .on('root.is_active', '=', dbBool(true)))
      .selectAll('device')
      .select([
        'root.root_public_key as active_root_public_key',
        'root.generation as user_identity_generation'
      ])
      .where('device.device_id', '=', String(target.subject_device_id))
      .where('device.user_id', '=', normalizedUserId)
      .executeTakeFirstOrThrow();
    return {
      historyTransferSettlements,
      certificate: mapCertificateRow(row),
      revokedDevice: mapDeviceRow(deviceRow),
      affectedRoomIds: change.leafRoomIds,
      revocationPending: change.nextTrustState === 'revocation_pending',
      activeRoot: mapIdentityRootRow(activeRoot)
    };
  });

  return {
    serverProfileId: normalizedServerProfileId,
    userId: normalizedUserId,
    historyTransferSettlements: result.historyTransferSettlements,
    certificateHash: result.certificate.certificateHash,
    certificate: result.certificate,
    revocation: normalizedSignedRevocation,
    revokedDeviceIds: [result.revokedDevice.deviceId],
    affectedRoomIds: result.affectedRoomIds,
    revocationPending: result.revocationPending,
    device: result.revokedDevice,
    previousUserIdentityRoot: result.activeRoot,
    activeUserIdentityRoot: result.activeRoot
  };
}

export async function finalizePendingDeviceRevocation({ serverProfileId, deviceId }) {
  assertRootAuthorityPersistenceReady();
  const normalizedServerProfileId = await requireServerProfileIdMatches(serverProfileId);
  const normalizedDeviceId = parseUuidId(deviceId, 'deviceId');

  return await runAuthorityWriteTransaction(async (trx) => {
    const device = await trx
      .selectFrom('e2ee_devices')
      .select(['device_id', 'user_id', 'trust_state'])
      .where('device_id', '=', normalizedDeviceId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!device || String(device.trust_state) !== 'revocation_pending') {
      return null;
    }
    const userId = String(device.user_id);
    const activeRoot = await requireActiveIdentityRoot(trx, {
      userId,
      serverProfileId: normalizedServerProfileId
    });
    const change = await recordDeviceTrustEpochChange(trx, {
      userId,
      deviceId: normalizedDeviceId,
      requestedTrustState: 'revoked',
      expectedTrustStates: ['revocation_pending'],
      operationId: null,
      reason: 'device-revoked'
    });
    if (change === null) {
      return null;
    }
    const deviceRow = await trx
      .selectFrom('e2ee_devices as device')
      .innerJoin('e2ee_user_identity_roots as root', (join) => join
        .onRef('root.user_id', '=', 'device.user_id')
        .on('root.server_profile_id', '=', normalizedServerProfileId)
        .on('root.is_active', '=', dbBool(true)))
      .selectAll('device')
      .select([
        'root.root_public_key as active_root_public_key',
        'root.generation as user_identity_generation'
      ])
      .where('device.device_id', '=', normalizedDeviceId)
      .where('device.user_id', '=', userId)
      .executeTakeFirstOrThrow();
    return {
      serverProfileId: normalizedServerProfileId,
      userId,
      device: mapDeviceRow(deviceRow),
      activeRoot: mapIdentityRootRow(activeRoot)
    };
  });
}

export async function listPendingDeviceRevocations({ userId, serverProfileId }) {
  assertRootAuthorityPersistenceReady();
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedServerProfileId = await requireServerProfileIdMatches(serverProfileId);

  const rows = await db()
    .selectFrom('e2ee_devices as device')
    .leftJoin('e2ee_room_mls_members as member', (join) => join
      .onRef('member.device_id', '=', 'device.device_id')
      .on('member.member_state', '=', 'active'))
    .select(['device.device_id', 'member.room_id'])
    .where('device.user_id', '=', normalizedUserId)
    .where('device.trust_state', '=', 'revocation_pending')
    .execute();
  const roomIdsByDeviceId = new Map();
  for (const row of rows) {
    const rowDeviceId = String(row.device_id);
    if (!roomIdsByDeviceId.has(rowDeviceId)) {
      roomIdsByDeviceId.set(rowDeviceId, []);
    }
    if (row.room_id !== null) {
      roomIdsByDeviceId.get(rowDeviceId).push(String(row.room_id));
    }
  }
  return {
    serverProfileId: normalizedServerProfileId,
    userId: normalizedUserId,
    pendingRevocations: [...roomIdsByDeviceId.entries()]
      .map(([pendingDeviceId, roomIds]) => ({ deviceId: pendingDeviceId, pendingRemovalRoomIds: roomIds.sort() }))
      .sort((left, right) => left.deviceId.localeCompare(right.deviceId))
  };
}

export async function storeRootEscrowBlob({
  userId,
  serverProfileId,
  enrollingDeviceId,
  registrationSessionId,
  rootGeneration,
  envelope,
  signedEnrollment
}) {
  assertRootAuthorityPersistenceReady();
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedServerProfileId = await requireServerProfileIdMatches(serverProfileId);
  const normalizedEnrollingDeviceId = parseUuidId(enrollingDeviceId, 'enrollingDeviceId');
  const normalizedRegistrationSessionId = parseUuidId(registrationSessionId, 'registrationSessionId');
  const normalizedGeneration = requireSafeInteger(Number(rootGeneration), 'rootGeneration');
  const normalizedEnvelope = validateEscrowEnvelope(envelope);
  const normalizedSignedEnrollment = signedEscrowEnrollmentPayload(signedEnrollment);
  const envelopeJson = JSON.stringify(normalizedEnvelope);
  const enrollmentJson = JSON.stringify(normalizedSignedEnrollment);

  const escrow = await runAuthorityWriteTransaction(async (trx) => {
    await lockRecoveryOpaqueAdmission(trx, { userId: normalizedUserId, serverProfileId: normalizedServerProfileId });
    const replacement = await lockStartedRecoveryKeyReplacement(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      registrationSessionId: normalizedRegistrationSessionId
    });
       const activeRoot = await requireActiveIdentityRoot(trx, {
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId
    });
    if (Number(activeRoot.generation) !== normalizedGeneration) {
      throw createCodedError(
        'E2EE_ROOT_ESCROW_GENERATION_NOT_ACTIVE',
        'root escrow enrollment must target the active identity root generation'
      );
    }
    await requireEligibleE2eeDevice(trx, {
      serverProfileId: normalizedServerProfileId,
      userId: normalizedUserId,
      deviceId: normalizedEnrollingDeviceId,
      purpose: 'root escrow enrollment'
    });
    const enrollingCertificate = await trx
      .selectFrom('e2ee_root_delegation_certificates')
      .select(['certificate_hash', 'revoked_at'])
      .where('user_id', '=', normalizedUserId)
      .where('root_generation', '=', normalizedGeneration)
      .where('subject_device_id', '=', normalizedEnrollingDeviceId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (!enrollingCertificate) {
      throw createCodedError(
        'E2EE_ROOT_ESCROW_ENROLLING_DEVICE_UNAUTHORIZED',
        'root escrow enrollment requires an unrevoked delegation certificate for the enrolling device under the active root generation'
      );
    }
    if (normalizedSignedEnrollment.enrollment.enrollingDeviceId !== normalizedEnrollingDeviceId) {
      throw createCodedError(
        'E2EE_ROOT_ESCROW_ENROLLMENT_BINDING_MISMATCH',
        'root escrow enrollment enrollingDeviceId does not match the authenticated enrolling device'
      );
    }
    assertEscrowEnrollmentBinding({
      enrollment: normalizedSignedEnrollment.enrollment,
      userId: normalizedUserId,
      serverProfileId: normalizedServerProfileId,
      activeRoot,
      envelope: normalizedEnvelope
    });
    verifyEscrowEnrollment({
      enrollment: normalizedSignedEnrollment.enrollment,
      signature: normalizedSignedEnrollment.signature,
      rootPublicKey: String(activeRoot.root_public_key)
    });
    const blobId = crypto.randomUUID();
    const row = await trx
      .insertInto('e2ee_root_escrow_blobs')
      .values(sqliteRecord({
        id: blobId,
        user_id: normalizedUserId,
        root_generation: normalizedGeneration,
        kdf_profile: ROOT_ESCROW_KDF_PROFILE,
        envelope_json: envelopeJson,
        enrollment_json: enrollmentJson,
        rotated_out_at: null
      }))
      .returningAll()
      .executeTakeFirstOrThrow();
    await stageRecoveryKeyEscrow(trx, { replacement, escrowBlobId: row.id });
    return mapEscrowRow(row);
  });

  return {
    serverProfileId: normalizedServerProfileId,
    userId: normalizedUserId,
    escrow
  };
}

export async function fetchRootEscrowBlob({
  userId,
  serverProfileId,
  rootGeneration
}) {
  assertRootAuthorityPersistenceReady();
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedServerProfileId = await requireServerProfileIdMatches(serverProfileId);
  const normalizedGeneration = requireSafeInteger(Number(rootGeneration), 'rootGeneration');
      const root = await db()
    .selectFrom('e2ee_user_identity_roots')
    .select(['root_id', 'generation', 'root_public_key', 'escrow_blob_id'])
    .where('user_id', '=', normalizedUserId)
    .where('server_profile_id', '=', normalizedServerProfileId)
    .where('generation', '=', normalizedGeneration)
    .where('is_active', '=', dbBool(true))
    .where('compromised', '=', dbBool(false))
    .executeTakeFirst();
  if (!root) {
    throw createCodedError('E2EE_ROOT_AUTHORITY_ROOT_NOT_FOUND', 'E2EE user identity root generation was not found');
  }
  const row = root.escrow_blob_id === null ? undefined : await db()
    .selectFrom('e2ee_root_escrow_blobs')
    .selectAll()
    .where('id', '=', String(root.escrow_blob_id))
    .where('user_id', '=', normalizedUserId)
    .where('root_generation', '=', normalizedGeneration)
    .where('rotated_out_at', 'is', null)
    .executeTakeFirst();
  if (!row) {
    throw createCodedError('E2EE_ROOT_ESCROW_BLOB_NOT_FOUND', 'root escrow blob was not found');
  }
  const storedEnrollment = signedEscrowEnrollmentPayload(
    parseJsonColumn(row.enrollment_json, 'e2ee_root_escrow_blobs.enrollment_json')
  );
  assertEscrowEnrollmentBinding({
    enrollment: storedEnrollment.enrollment,
    userId: normalizedUserId,
    serverProfileId: normalizedServerProfileId,
    activeRoot: root,
    envelope: validateEscrowEnvelope(parseJsonColumn(row.envelope_json, 'e2ee_root_escrow_blobs.envelope_json'))
  });
  verifyEscrowEnrollment({
    enrollment: storedEnrollment.enrollment,
    signature: storedEnrollment.signature,
    rootPublicKey: String(root.root_public_key)
  });
  return {
    serverProfileId: normalizedServerProfileId,
    userId: normalizedUserId,
    escrow: mapEscrowRow(row)
  };
}

export default {
  ROOT_ESCROW_KDF_PROFILE,
  getActiveRootRow,
  listCertificatesForUser,
  storeDelegationCertificate,
  revokeDelegationCertificate,
  storeRootEscrowBlob,
  fetchRootEscrowBlob
};

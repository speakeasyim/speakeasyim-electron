import { assertDeviceCredentialIds } from '../../shared/e2eeIdentityIdContract.mjs';
import { parseUuidId as requireUuid, parseUuidId, parseBetterAuthId, parseServerProfileId } from '../../shared/idFamilyContract.mjs';
import crypto from 'crypto';
import { createRequire } from 'module';
import { sql } from 'kysely';
import { isPostgres, isSqlite } from './kyselyDb.js';
import { isoTimestamp } from './serverDateTime.js';
import {
  E2EE_CIPHERSUITE,
  E2EE_MLS_PROTOCOL_VERSION,
  getServerProfileIdInTransaction
} from './e2eeServerProfileDb.js';

const require = createRequire(import.meta.url);
const rootSigningWasm = require('./e2ee/wasm/speakeasy_e2ee_mls.js');

export async function requireServerProfileIdMatchesInTransaction(trx, serverProfileId) {
  const actual = await getServerProfileIdInTransaction(trx);
  if (serverProfileId !== actual) {
    throw new Error('serverProfileId does not match this server');
  }
  return actual;
}

export const E2EE_DEVICE_CREDENTIAL_VERSION = 'speakeasy-device-credential-v2';

export const E2EE_DEVICE_TRUST_STATE = Object.freeze({
  TRUSTED: 'trusted',
  REPLACEMENT_PENDING: 'replacement_pending',
  REVOCATION_PENDING: 'revocation_pending',
  REVOKED: 'revoked'
});
const DEVICE_PAYLOAD_FIELDS = Object.freeze([
  'deviceId',
  'deviceLabel',
  'identityPublicKey',
  'hpkePublicKey',
  'publicCredential',
  'ciphersuite',
  'protocolVersion'
]);
const DEVICE_CREDENTIAL_FIELDS = Object.freeze([
  'credentialVersion',
  'serverProfileId',
  'userId',
  'userIdentityPublicKey',
  'userIdentityGeneration',
  'deviceId',
  'deviceIdentityPublicKey',
  'deviceLabel',
  'createdAt',
  'issuerCertificateChain',
  'deviceSignatureByUserIdentityKey'
]);
const DEVICE_CREDENTIAL_BINDING_FIELDS = Object.freeze([
  'serverProfileId',
  'userId',
  'deviceId',
  'deviceIdentityPublicKey',
  'userIdentityPublicKey',
  'userIdentityGeneration',
  'createdAt'
]);
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export const E2EE_DEVICE_LABEL_MAX_CHARACTERS = 128;
export const E2EE_DEVICE_PUBLIC_CREDENTIAL_MAX_BYTES = 64 * 1024;
export const E2EE_DEVICE_BINARY_MAX_BYTES = 16 * 1024 * 1024;

export function assertDevicePersistenceReady() {
  if (!isPostgres() && !isSqlite()) {
    throw new Error('E2EE device persistence requires DB_TYPE=postgres or DB_TYPE=sqlite.');
  }
}

export function lockForUpdate(query, of = undefined) {
  if (!isPostgres()) {
    return query;
  }
  return of === undefined ? query.forUpdate() : query.forUpdate(of);
}
export function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

export function assertExactObject(value, fields, label) {
  assertPlainObject(value, label);
  const expected = [...fields].sort();
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} shape is invalid`);
  }
}

export function requireArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
  return value;
}

export function requireString(value, fieldName) {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} is required`);
  }
  const trimmed = value;
  if (!trimmed) {
    throw new Error(`${fieldName} is required`);
  }
  return trimmed;
}

export { requireUuid };

export function requireSafeInteger(value, fieldName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${fieldName} must be a safe integer`);
  }
  return value;
}

export function decodeBase64Url(
  fieldName,
  value,
  { minBytes = 1, maxBytes = E2EE_DEVICE_BINARY_MAX_BYTES } = {}
) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || !Number.isSafeInteger(minBytes)
    || !Number.isSafeInteger(maxBytes)
    || minBytes < 1
    || maxBytes < minBytes
  ) {
    throw new Error(`${fieldName} base64url contract is invalid`);
  }
  if (value.length > Math.ceil(maxBytes * 4 / 3)) {
    throw createCodedError('E2EE_BINARY_TOO_LARGE', `${fieldName} exceeds the binary limit`);
  }
  if (value.trim() !== value || value.includes('=') || !BASE64URL_PATTERN.test(value)) {
    throw new Error(`${fieldName} must be unpadded base64url`);
  }
  const buffer = Buffer.from(value, 'base64url');
  if (buffer.length < minBytes || buffer.length > maxBytes || buffer.toString('base64url') !== value) {
    throw new Error(`${fieldName} must be canonical base64url`);
  }
  return buffer;
}

export function encodeBase64Url(value) {
  if (Buffer.isBuffer(value)) {
    return value.toString('base64url');
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64url');
  }
  throw new Error('database binary value is not a byte buffer');
}
export function createCodedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
export function canonicalJsonBytes(value, fields, label) {
  assertExactObject(value, fields, label);
  return Buffer.from(JSON.stringify(value), 'utf8');
}

export function verifyEd25519Signature({ publicKeyBytes, payloadBytes, signatureBytes, label }) {
  if (!Buffer.isBuffer(publicKeyBytes) || publicKeyBytes.length !== 32) {
    throw new Error(`${label} public key must be 32 bytes`);
  }
  if (!Buffer.isBuffer(signatureBytes) || signatureBytes.length !== 64) {
    throw new Error(`${label} signature must be 64 bytes`);
  }

  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, publicKeyBytes]),
    format: 'der',
    type: 'spki'
  });
  if (!crypto.verify(null, payloadBytes, publicKey, signatureBytes)) {
    throw new Error(`${label} signature verification failed`);
  }
}

export function signedCertificatePayload(signedCertificate, label) {
  assertPlainObject(signedCertificate, label);
  assertPlainObject(signedCertificate.certificate, `${label}.certificate`);
  requireString(signedCertificate.signature, `${label}.signature`);
  return {
    certificate: signedCertificate.certificate,
    signature: signedCertificate.signature
  };
}

function nowIsoMillis() {
  return new Date().toISOString();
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
      typeof error?.message === 'string' && error.message ? error.message : 'root signing verification failed'
    );
  }
}

async function revokedCertificates(trx, { userId, rootGeneration }) {
  const rows = await trx
    .selectFrom('e2ee_root_delegation_certificates')
    .select(['certificate_hash', 'revoked_at'])
    .where('user_id', '=', userId)
    .where('root_generation', '=', rootGeneration)
    .where('revoked_at', 'is not', null)
    .execute();
  return rows.map((row) => ({ certificateHash: String(row.certificate_hash), revokedAt: toIsoString(row.revoked_at) }));
}

async function revokedDeviceIds(trx, { userId }) {
  const rows = await trx
    .selectFrom('e2ee_devices')
    .select(['device_id'])
    .where('user_id', '=', userId)
    .where('trust_state', '=', E2EE_DEVICE_TRUST_STATE.REVOKED)
    .execute();
  return rows.map((row) => String(row.device_id));
}

function decodeCredential(publicCredential) {
  const credentialBytes = decodeBase64Url('device.publicCredential', publicCredential);
  let credential;
  try {
    credential = JSON.parse(credentialBytes.toString('utf8'));
  } catch {
    throw new Error('device.publicCredential must contain a credential JSON object');
  }
  assertDeviceCredentialIds(credential);
  assertExactObject(credential, DEVICE_CREDENTIAL_FIELDS, 'device.publicCredential');
  return credential;
}

export function decodePublicDeviceCredential(publicCredential, label = 'device.publicCredential') {
  return decodeCredentialBytes(publicCredential, label);
}


export function normalizeCredentialObject(credential, label) {
  assertDeviceCredentialIds(credential);
  assertExactObject(credential, DEVICE_CREDENTIAL_FIELDS, label);
  return {
    credentialVersion: requireString(credential.credentialVersion, `${label}.credentialVersion`),
    serverProfileId: parseServerProfileId(credential.serverProfileId, `${label}.serverProfileId`),
    userId: parseBetterAuthId(credential.userId, `${label}.userId`),
    userIdentityPublicKey: requireString(credential.userIdentityPublicKey, `${label}.userIdentityPublicKey`),
    userIdentityGeneration: requireSafeInteger(
      credential.userIdentityGeneration,
      `${label}.userIdentityGeneration`,
      { min: 1 }
    ),
    deviceId: parseUuidId(credential.deviceId, `${label}.deviceId`),
    deviceIdentityPublicKey: requireString(credential.deviceIdentityPublicKey, `${label}.deviceIdentityPublicKey`),
    deviceLabel: requireString(credential.deviceLabel, `${label}.deviceLabel`),
    createdAt: requireString(credential.createdAt, `${label}.createdAt`),
    issuerCertificateChain: requireArray(
      credential.issuerCertificateChain,
      `${label}.issuerCertificateChain`
    ).map((entry, index) => signedCertificatePayload(entry, `${label}.issuerCertificateChain[${index}]`)),
    deviceSignatureByUserIdentityKey: requireString(
      credential.deviceSignatureByUserIdentityKey,
      `${label}.deviceSignatureByUserIdentityKey`
    )
  };
}

function decodeCredentialBytes(credentialBytes, label) {
  let credential;
  try {
    credential = JSON.parse(Buffer.from(credentialBytes).toString('utf8'));
  } catch {
    throw new Error(`${label} must contain a credential JSON object`);
  }
  assertDeviceCredentialIds(credential);
  assertExactObject(credential, DEVICE_CREDENTIAL_FIELDS, label);
  const normalized = {
    credentialVersion: requireString(credential.credentialVersion, `${label}.credentialVersion`),
    serverProfileId: parseServerProfileId(credential.serverProfileId, `${label}.serverProfileId`),
    userId: parseBetterAuthId(credential.userId, `${label}.userId`),
    userIdentityPublicKey: requireString(credential.userIdentityPublicKey, `${label}.userIdentityPublicKey`),
    userIdentityGeneration: requireSafeInteger(
      credential.userIdentityGeneration,
      `${label}.userIdentityGeneration`,
      { min: 1 }
    ),
    deviceId: parseUuidId(credential.deviceId, `${label}.deviceId`),
    deviceIdentityPublicKey: requireString(credential.deviceIdentityPublicKey, `${label}.deviceIdentityPublicKey`),
    deviceLabel: requireString(credential.deviceLabel, `${label}.deviceLabel`),
    createdAt: requireString(credential.createdAt, `${label}.createdAt`),
    issuerCertificateChain: requireArray(
      credential.issuerCertificateChain,
      `${label}.issuerCertificateChain`
    ).map((entry, index) => signedCertificatePayload(entry, `${label}.issuerCertificateChain[${index}]`)),
    deviceSignatureByUserIdentityKey: requireString(
      credential.deviceSignatureByUserIdentityKey,
      `${label}.deviceSignatureByUserIdentityKey`
    )
  };
  return {
    ...normalized,
    userIdentityPublicKeyBytes: decodeBase64Url(`${label}.userIdentityPublicKey`, normalized.userIdentityPublicKey),
    deviceIdentityPublicKeyBytes: decodeBase64Url(
      `${label}.deviceIdentityPublicKey`,
      normalized.deviceIdentityPublicKey
    ),
    deviceSignatureByUserIdentityKeyBytes: decodeBase64Url(
      `${label}.deviceSignatureByUserIdentityKey`,
      normalized.deviceSignatureByUserIdentityKey
    )
  };
}

function unsignedCredentialSignaturePayload(credential) {
  const binding = {
    serverProfileId: credential.serverProfileId,
    userId: credential.userId,
    deviceId: credential.deviceId,
    deviceIdentityPublicKey: credential.deviceIdentityPublicKey,
    userIdentityPublicKey: credential.userIdentityPublicKey,
    userIdentityGeneration: credential.userIdentityGeneration,
    createdAt: credential.createdAt
  };
  return canonicalJsonBytes(binding, DEVICE_CREDENTIAL_BINDING_FIELDS, 'device credential binding');
}

async function verifyDeviceCredentialSignature(trx, credential, {
  userId,
  expectedRootPublicKey,
  rootGeneration,
  chainValidationTimes,
  label
}) {
  const validationInstants = requireArray(
    chainValidationTimes,
    `${label}.chainValidationTimes`
  ).map((value, index) => requireString(value, `${label}.chainValidationTimes[${index}]`));
  if (validationInstants.length === 0) {
    throw new Error(`${label}.chainValidationTimes must contain at least one instant`);
  }
  const issuerCertificateChain = requireArray(
    credential.issuerCertificateChain,
    `${label}.issuerCertificateChain`
  ).map((entry, index) => signedCertificatePayload(entry, `${label}.issuerCertificateChain[${index}]`));
  if (issuerCertificateChain.length > 1) {
    throw createCodedError(
      'E2EE_DEVICE_CREDENTIAL_ISSUER_CHAIN_TOO_DEEP',
      `${label} issuerCertificateChain supports at most one delegation certificate`
    );
  }
  let publicKeyBytes;
  if (issuerCertificateChain.length === 0) {
    publicKeyBytes = decodeBase64Url(`${label}.userIdentityPublicKey`, credential.userIdentityPublicKey);
  } else {
    const issuerCertificate = issuerCertificateChain[0].certificate;
    const issuerPublicKey = requireString(
      issuerCertificate.subjectDevicePublicKey,
      `${label}.issuerCertificateChain[0].certificate.subjectDevicePublicKey`
    );
    const revokedHashes = await revokedCertificates(trx, {
      userId,
      rootGeneration
    });
    const revokedDevices = await revokedDeviceIds(trx, { userId });
    for (const now of validationInstants) {
      callRootWasm('verifyRootDelegationChain', {
        payloadSignerDevicePublicKey: issuerPublicKey,
        certificateChain: issuerCertificateChain,
        expectedRootPublicKey,
        requiredCapability: 'device-link-approval',
        now,
        subjectIssuedAt: credential.createdAt,
        revokedCertificates: revokedHashes,
        revokedDeviceIds: revokedDevices
      }, 'E2EE_ROOT_DELEGATION_CHAIN_INVALID');
    }
    publicKeyBytes = decodeBase64Url(`${label}.issuerCertificateChain[0].certificate.subjectDevicePublicKey`, issuerPublicKey);
  }
  verifyEd25519Signature({
    publicKeyBytes,
    payloadBytes: unsignedCredentialSignaturePayload(credential),
    signatureBytes: credential.deviceSignatureByUserIdentityKeyBytes
      ? credential.deviceSignatureByUserIdentityKeyBytes
      : decodeBase64Url(`${label}.deviceSignatureByUserIdentityKey`, credential.deviceSignatureByUserIdentityKey),
    label
  });
}

        export async function verifyStoredDeviceCredentialBindingInTransaction(trx, credential, {
  serverProfileId,
  userId,
  deviceId,
  deviceLabel,
  identityPublicKey,
  rootPublicKey,
  rootGeneration,
  label
}) {
  const scopeLabel = requireString(label, 'stored device credential label');
  assertPlainObject(credential, scopeLabel);
  const expectedServerProfileId = parseServerProfileId(serverProfileId, `${scopeLabel} expected serverProfileId`);
  const expectedUserId = parseBetterAuthId(userId, `${scopeLabel} expected userId`);
  const expectedDeviceId = requireUuid(deviceId, `${scopeLabel} expected deviceId`);
  const expectedDeviceLabel = requireString(deviceLabel, `${scopeLabel} expected deviceLabel`);
  const expectedIdentityPublicKey = requireString(identityPublicKey, `${scopeLabel} expected identityPublicKey`);
  const expectedRootPublicKey = requireString(rootPublicKey, `${scopeLabel} expected rootPublicKey`);
  const expectedRootGeneration = requireSafeInteger(
    rootGeneration,
    `${scopeLabel} expected rootGeneration`,
    { min: 1 }
  );

  const normalizedCredential = {
    credentialVersion: requireString(credential.credentialVersion, `${scopeLabel}.credentialVersion`),
    serverProfileId: parseServerProfileId(credential.serverProfileId, `${scopeLabel}.serverProfileId`),
    userId: parseBetterAuthId(credential.userId, `${scopeLabel}.userId`),
    userIdentityPublicKey: requireString(credential.userIdentityPublicKey, `${scopeLabel}.userIdentityPublicKey`),
    userIdentityGeneration: requireSafeInteger(
      credential.userIdentityGeneration,
      `${scopeLabel}.userIdentityGeneration`,
      { min: 1 }
    ),
    deviceId: parseUuidId(credential.deviceId, `${scopeLabel}.deviceId`),
    deviceIdentityPublicKey: requireString(credential.deviceIdentityPublicKey, `${scopeLabel}.deviceIdentityPublicKey`),
    deviceLabel: requireString(credential.deviceLabel, `${scopeLabel}.deviceLabel`),
    createdAt: requireString(credential.createdAt, `${scopeLabel}.createdAt`),
    issuerCertificateChain: requireArray(
      credential.issuerCertificateChain,
      `${scopeLabel}.issuerCertificateChain`
    ).map((entry, index) => signedCertificatePayload(entry, `${scopeLabel}.issuerCertificateChain[${index}]`)),
    deviceSignatureByUserIdentityKey: requireString(
      credential.deviceSignatureByUserIdentityKey,
      `${scopeLabel}.deviceSignatureByUserIdentityKey`
    )
  };

  if (normalizedCredential.credentialVersion !== E2EE_DEVICE_CREDENTIAL_VERSION) {
    throw new Error(`${scopeLabel} credentialVersion is not supported`);
  }
  if (normalizedCredential.serverProfileId !== expectedServerProfileId) {
    throw new Error(`${scopeLabel} serverProfileId does not match`);
  }
  if (normalizedCredential.userId !== expectedUserId) {
    throw new Error(`${scopeLabel} userId does not match`);
  }
  if (normalizedCredential.deviceId !== expectedDeviceId) {
    throw new Error(`${scopeLabel} deviceId does not match`);
  }
  if (normalizedCredential.deviceLabel !== expectedDeviceLabel) {
    throw new Error(`${scopeLabel} deviceLabel does not match`);
  }
  if (normalizedCredential.deviceIdentityPublicKey !== expectedIdentityPublicKey) {
    throw new Error(`${scopeLabel} device identity key does not match`);
  }
  if (normalizedCredential.userIdentityPublicKey !== expectedRootPublicKey) {
    throw new Error(`${scopeLabel} active root public key does not match`);
  }
  if (normalizedCredential.userIdentityGeneration !== expectedRootGeneration) {
    throw new Error(`${scopeLabel} active root generation does not match`);
  }

  await verifyDeviceCredentialSignature(trx, {
    ...normalizedCredential,
    deviceSignatureByUserIdentityKeyBytes: decodeBase64Url(
      `${scopeLabel}.deviceSignatureByUserIdentityKey`,
      normalizedCredential.deviceSignatureByUserIdentityKey
    )
  }, {
    userId: expectedUserId,
    expectedRootPublicKey,
    rootGeneration: expectedRootGeneration,
    chainValidationTimes: [normalizedCredential.createdAt],
    label: scopeLabel
  });
  return true;
}

export async function normalizeApprovedLinkedCredentialInTransaction(trx, approvedCredential, {
  serverProfileId,
  userId,
  normalizedDevice,
  approverCredential,
  activeRoot
}) {
  const credentialBytes = decodeBase64Url('approvedCredential', approvedCredential);
  const credential = decodeCredentialBytes(credentialBytes, 'approvedCredential');
  if (credential.credentialVersion !== E2EE_DEVICE_CREDENTIAL_VERSION) {
    throw new Error('approvedCredential credentialVersion is not supported');
  }
  if (credential.serverProfileId !== serverProfileId) {
    throw new Error('approvedCredential serverProfileId does not match');
  }
  if (credential.userId !== userId) {
    throw new Error('approvedCredential userId does not match');
  }
  if (credential.deviceId !== normalizedDevice.deviceId) {
    throw new Error('approvedCredential deviceId does not match');
  }
  if (credential.deviceLabel !== normalizedDevice.deviceLabel) {
    throw new Error('approvedCredential deviceLabel does not match');
  }
  if (credential.deviceIdentityPublicKey !== normalizedDevice.identityPublicKey) {
    throw new Error('approvedCredential device identity key does not match');
  }
  if (credential.userIdentityPublicKey !== approverCredential.userIdentityPublicKey) {
    throw new Error('approvedCredential user identity key does not match approver');
  }
  await verifyDeviceCredentialSignature(trx, credential, {
    userId,
    expectedRootPublicKey: String(activeRoot.root_public_key),
    rootGeneration: Number(activeRoot.generation),
    chainValidationTimes: [credential.createdAt, nowIsoMillis()],
    label: 'approved linked device credential'
  });
  return {
    credential,
    credentialBytes
  };
}

export async function normalizeDevicePayloadInTransaction(trx, device, { serverProfileId, userId, expectedRootPublicKey = null }) {
  assertExactObject(device, DEVICE_PAYLOAD_FIELDS, 'device');

  const normalized = {
    deviceId: requireUuid(device.deviceId, 'device.deviceId'),
    deviceLabel: requireString(device.deviceLabel, 'device.deviceLabel'),
    identityPublicKey: requireString(device.identityPublicKey, 'device.identityPublicKey'),
    hpkePublicKey: requireString(device.hpkePublicKey, 'device.hpkePublicKey'),
    publicCredential: requireString(device.publicCredential, 'device.publicCredential'),
    ciphersuite: requireString(device.ciphersuite, 'device.ciphersuite'),
    protocolVersion: requireString(device.protocolVersion, 'device.protocolVersion')
  };
  if (normalized.deviceLabel.length > E2EE_DEVICE_LABEL_MAX_CHARACTERS) {
    throw new Error(`device.deviceLabel must be at most ${E2EE_DEVICE_LABEL_MAX_CHARACTERS} characters`);
  }

  if (normalized.ciphersuite !== E2EE_CIPHERSUITE) {
    throw new Error('device.ciphersuite is not supported');
  }
  if (normalized.protocolVersion !== E2EE_MLS_PROTOCOL_VERSION) {
    throw new Error('device.protocolVersion is not supported');
  }

  const identityPublicKey = decodeBase64Url('device.identityPublicKey', normalized.identityPublicKey, {
    minBytes: 32,
    maxBytes: 32
  });
  const hpkePublicKey = decodeBase64Url('device.hpkePublicKey', normalized.hpkePublicKey, {
    minBytes: 32,
    maxBytes: 32
  });
  const publicCredential = decodeBase64Url('device.publicCredential', normalized.publicCredential, {
    minBytes: 1,
    maxBytes: E2EE_DEVICE_PUBLIC_CREDENTIAL_MAX_BYTES
  });
  const credential = decodeCredential(normalized.publicCredential);
  requireString(credential.credentialVersion, 'device.publicCredential.credentialVersion');
  parseServerProfileId(credential.serverProfileId, 'device.publicCredential.serverProfileId');
  parseBetterAuthId(credential.userId, 'device.publicCredential.userId');
  requireString(credential.userIdentityPublicKey, 'device.publicCredential.userIdentityPublicKey');
  requireSafeInteger(credential.userIdentityGeneration, 'device.publicCredential.userIdentityGeneration', { min: 1 });
  parseUuidId(credential.deviceId, 'device.publicCredential.deviceId');
  requireString(credential.deviceIdentityPublicKey, 'device.publicCredential.deviceIdentityPublicKey');
  requireString(credential.deviceLabel, 'device.publicCredential.deviceLabel');
  requireString(credential.createdAt, 'device.publicCredential.createdAt');
  requireArray(credential.issuerCertificateChain, 'device.publicCredential.issuerCertificateChain').forEach((entry, index) => {
    signedCertificatePayload(entry, `device.publicCredential.issuerCertificateChain[${index}]`);
  });
  requireString(
    credential.deviceSignatureByUserIdentityKey,
    'device.publicCredential.deviceSignatureByUserIdentityKey'
  );

  if (credential.credentialVersion !== E2EE_DEVICE_CREDENTIAL_VERSION) {
    throw new Error('device.publicCredential credentialVersion is not supported');
  }
  if (credential.serverProfileId !== serverProfileId) {
    throw new Error('device.publicCredential serverProfileId does not match');
  }
  if (credential.userId !== userId) {
    throw new Error('device.publicCredential userId does not match');
  }
  if (credential.deviceId !== normalized.deviceId) {
    throw new Error('device.publicCredential deviceId does not match');
  }
  if (credential.deviceLabel !== normalized.deviceLabel) {
    throw new Error('device.publicCredential deviceLabel does not match');
  }
  if (credential.deviceIdentityPublicKey !== normalized.identityPublicKey) {
    throw new Error('device.publicCredential identity key does not match');
  }
  if (credential.userIdentityPublicKey === credential.deviceIdentityPublicKey) {
    throw createCodedError(
      'E2EE_DEVICE_CREDENTIAL_ALIASED_IDENTITY',
      'device.publicCredential user identity key must be distinct from the device identity key'
    );
  }
  decodeBase64Url('device.publicCredential.userIdentityPublicKey', credential.userIdentityPublicKey, {
    minBytes: 32,
    maxBytes: 32
  });
  const deviceSignatureBytes = decodeBase64Url(
    'device.publicCredential.deviceSignatureByUserIdentityKey',
    credential.deviceSignatureByUserIdentityKey,
    { minBytes: 64, maxBytes: 64 }
  );
  await verifyDeviceCredentialSignature(trx, {
    ...credential,
    deviceIdentityPublicKey: normalized.identityPublicKey,
    deviceSignatureByUserIdentityKeyBytes: deviceSignatureBytes
  }, {
    userId,
    expectedRootPublicKey: expectedRootPublicKey || credential.userIdentityPublicKey,
    rootGeneration: credential.userIdentityGeneration,
    chainValidationTimes: [credential.createdAt, nowIsoMillis()],
    label: 'device credential root-key'
  });

  const deviceFingerprint = crypto
    .createHash('sha256')
    .update(identityPublicKey)
    .digest('base64url');

  return {
    ...normalized,
    credential,
    identityPublicKeyBytes: identityPublicKey,
    hpkePublicKeyBytes: hpkePublicKey,
    publicCredentialBytes: publicCredential,
    deviceFingerprint
  };
}


export function toIsoString(value) {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.length > 0) {
    return isoTimestamp(value, 'timestamp');
  }
  return null;
}

export function mapDeviceRow(row) {
  const credential = decodeCredentialBytes(row.public_credential, 'e2ee_devices.public_credential');
  const activeRootPublicKey = row.active_root_public_key === undefined || row.active_root_public_key === null
    ? null
    : String(row.active_root_public_key);
  return {
    deviceId: String(row.device_id),
    userId: String(row.user_id),
    deviceLabel: String(row.device_label),
    identityPublicKey: encodeBase64Url(row.identity_public_key),
    hpkePublicKey: encodeBase64Url(row.hpke_public_key),
    publicCredential: encodeBase64Url(row.public_credential),
    deviceFingerprint: String(row.device_fingerprint),
    trustState: String(row.trust_state),
    userIdentityPublicKey: credential.userIdentityPublicKey,
    userIdentityGeneration: Number(row.user_identity_generation || 1),
    identityEligibility: activeRootPublicKey === null
      ? 'no-active-root'
      : activeRootPublicKey === credential.userIdentityPublicKey
        ? 'eligible'
        : 'ineligible',
    linkedByDeviceId: row.linked_by_device_id === null ? null : String(row.linked_by_device_id),
    linkedAt: toIsoString(row.linked_at),
    createdAt: toIsoString(row.created_at),
    lastSeenAt: toIsoString(row.last_seen_at)
  };
}


   export async function lockE2eeRootAuthorityInTransaction(trx, {
  userId,
  serverProfileId,
  allowMissing = false
}) {
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedServerProfileId = parseServerProfileId(serverProfileId, 'serverProfileId');
  if (isPostgres()) {
    const lockKey = `e2ee-root-authority:${normalizedUserId}:${normalizedServerProfileId}`;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx);
  }
  const query = trx
    .selectFrom('e2ee_user_identity_roots')
    .selectAll()
    .where('user_id', '=', normalizedUserId)
    .where('server_profile_id', '=', normalizedServerProfileId)
    .where('is_active', '=', true);
  const root = await lockForUpdate(query).executeTakeFirst();
  if (!root && !allowMissing) {
    throw new Error('active E2EE user identity root was not found');
  }
  return root ?? null;
}

export async function requireActiveIdentityRootInTransaction(trx, args) {
  return await lockE2eeRootAuthorityInTransaction(trx, { ...args, allowMissing: false });
}

export function requireDeviceMatchesActiveRoot(activeRoot, {
  deviceRootPublicKey,
  deviceRootGeneration = null,
  reason
}) {
  if (!activeRoot ||
    String(activeRoot.root_public_key) !== deviceRootPublicKey ||
    Number(activeRoot.generation) < 1 ||
    (deviceRootGeneration !== null && Number(activeRoot.generation) !== deviceRootGeneration)
  ) {
    throw new Error(reason);
  }
  return activeRoot;
}

export function activeRootResponse(root) {
  if (!root) {
    return null;
  }
  return {
    userId: String(root.user_id),
    serverProfileId: String(root.server_profile_id),
    rootPublicKey: String(root.root_public_key),
    generation: Number(root.generation),
    activatedByDeviceId: String(root.activated_by_device_id),
    activatedAt: toIsoString(root.activated_at),
    createdAt: toIsoString(root.created_at)
  };
}

export async function requireEligibleE2eeDevice(trx, {
  serverProfileId,
  userId,
  deviceId,
  purpose,
  forUpdate = true
}) {
  const normalizedServerProfileId = parseServerProfileId(serverProfileId, 'serverProfileId');
  const normalizedUserId = parseBetterAuthId(userId, 'userId');
  const normalizedDeviceId = requireUuid(deviceId, 'deviceId');
  const normalizedPurpose = requireString(purpose, 'purpose');

  const row = await trx
    .selectFrom('e2ee_devices as device')
    .leftJoin('e2ee_user_identity_roots as root', (join) => join
      .onRef('root.user_id', '=', 'device.user_id')
      .on('root.server_profile_id', '=', normalizedServerProfileId)
      .on('root.is_active', '=', true))
    .selectAll('device')
    .select([
      'root.root_public_key as active_root_public_key',
      'root.generation as active_root_generation'
    ])
    .where('device.device_id', '=', normalizedDeviceId)
    .$if(forUpdate === true, (query) => query.$call((builder) => lockForUpdate(builder, 'device')))
    .executeTakeFirst();

  if (!row) {
    throw createCodedError(
      'E2EE_LOCAL_IDENTITY_RECOVERY_REQUIRED',
      `${normalizedPurpose} requires a registered E2EE device`
    );
  }
  if (String(row.user_id) !== normalizedUserId) {
    throw createCodedError(
      'E2EE_LOCAL_IDENTITY_RECOVERY_REQUIRED',
      `${normalizedPurpose} requires a device for the authenticated user`
    );
  }
  if (String(row.trust_state) === E2EE_DEVICE_TRUST_STATE.REVOKED || String(row.trust_state) === E2EE_DEVICE_TRUST_STATE.REVOCATION_PENDING) {
    throw createCodedError('E2EE_DEVICE_REVOKED', `${normalizedPurpose} device is revoked`);
  }
  if (String(row.trust_state) !== E2EE_DEVICE_TRUST_STATE.TRUSTED) {
    throw createCodedError(
      'E2EE_LOCAL_IDENTITY_RECOVERY_REQUIRED',
      `${normalizedPurpose} requires a trusted E2EE device`
    );
  }

  const credential = decodePublicDeviceCredential(row.public_credential, 'eligible device publicCredential');
  if (credential.serverProfileId !== normalizedServerProfileId) {
    throw createCodedError(
      'E2EE_DEVICE_ROOT_MISMATCH',
      `${normalizedPurpose} device credential belongs to a different server profile`
    );
  }
  if (credential.userId !== normalizedUserId || credential.deviceId !== normalizedDeviceId) {
    throw createCodedError(
      'E2EE_LOCAL_IDENTITY_RECOVERY_REQUIRED',
      `${normalizedPurpose} device credential does not match the requester`
    );
  }
  if (row.active_root_public_key === null || row.active_root_generation === null) {
    throw createCodedError(
      'E2EE_LOCAL_IDENTITY_RECOVERY_REQUIRED',
      `${normalizedPurpose} requires an active E2EE identity root`
    );
  }
  if (String(row.active_root_public_key) !== credential.userIdentityPublicKey) {
    throw createCodedError(
      'E2EE_DEVICE_ROOT_MISMATCH',
      `${normalizedPurpose} device credential does not match the active E2EE identity root`
    );
  }
  if (Number(row.active_root_generation) !== credential.userIdentityGeneration) {
    throw createCodedError(
      'E2EE_DEVICE_STALE_GENERATION',
      `${normalizedPurpose} device credential generation is stale`
    );
  }

  return {
    ...row,
    active_root_public_key: row.active_root_public_key,
    user_identity_generation: Number(row.active_root_generation),
    credential
  };
}

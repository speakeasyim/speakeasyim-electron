import { parseUuidId, parseBetterAuthId, parseServerProfileId } from '../../shared/idFamilyContract.mjs';
import crypto from 'crypto';

import { lockForUpdate } from './e2eeRecovery/contracts.js';
import { toDbTimestamp } from './serverDateTime.js';
import {
  RECOVERY_ED25519_SIGNATURE_BYTES,
  RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES,
  RECOVERY_SHA256_BYTES
} from '../../shared/e2eeRecoveryBinaryContract.mjs';
import {
  RECOVERY_PROVIDER_ASSERTION_FIELDS,
  RECOVERY_PROVIDER_ASSERTION_MAX_TTL_MS,
  RECOVERY_PROVIDER_ASSERTION_VERSION,
  RECOVERY_PROVIDER_EXTERNAL_ASSERTION_DECISIONS,
  stableRecoveryProviderAssertionPayload
} from '../../shared/e2eeRecoveryProviderAssertionContract.mjs';

export { RECOVERY_PROVIDER_ASSERTION_VERSION };

const PROVIDER_KINDS = new Set(['official_helper', 'custom_helper', 'hardware_enclave', 'threshold_coordinator']);
const CHECK_KINDS = new Set(['threshold_quorum', 'enclave_attestation', 'external_helper_authorization']);
const EXTERNAL_DECISIONS = new Set(RECOVERY_PROVIDER_EXTERNAL_ASSERTION_DECISIONS);
const ASSERTION_ISSUED_AT_SKEW_MS = 60 * 1000;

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

function requireEnum(value, allowedValues, fieldName) {
  const normalized = requireString(value, fieldName);
  if (!allowedValues.has(normalized)) {
    throw new Error(`${fieldName} is not supported`);
  }
  return normalized;
}

function requireNullableSafeInteger(value, fieldName) {
  if (value === null) {
    return null;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${fieldName} must be a positive safe integer or null`);
  }
  return value;
}

function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64url');
}

function decodeBase64Url(value, fieldName) {
  const normalized = requireString(value, fieldName);
  if (normalized.includes('=') || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw new Error(`${fieldName} must be unpadded base64url`);
  }
  const decoded = Buffer.from(normalized, 'base64url');
  if (decoded.length === 0 || decoded.toString('base64url') !== normalized) {
    throw new Error(`${fieldName} must be canonical base64url`);
  }
  return decoded;
}

function decodeFixedBase64Url(value, fieldName, byteLength) {
  const decoded = decodeBase64Url(value, fieldName);
  if (decoded.length !== byteLength) {
    throw new Error(`${fieldName} must decode to ${byteLength} bytes`);
  }
  return decoded;
}

function requireIsoTimestamp(value, fieldName) {
  const normalized = requireString(value, fieldName);
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${fieldName} must be an ISO timestamp`);
  }
  return parsed;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest();
}

function keyFingerprint(publicKeyDer) {
  return encodeBase64Url(sha256(publicKeyDer));
}

function assertExactAssertionFields(assertion) {
  if (!assertion || typeof assertion !== 'object' || Array.isArray(assertion)) {
    throw new Error('provider assertion must be an object');
  }
  const allowed = new Set(RECOVERY_PROVIDER_ASSERTION_FIELDS);
  for (const key of Object.keys(assertion)) {
    if (!allowed.has(key)) {
      throw new Error(`provider assertion field ${key} is not allowed`);
    }
  }
  for (const key of RECOVERY_PROVIDER_ASSERTION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(assertion, key)) {
      throw new Error(`provider assertion field ${key} is required`);
    }
  }
}

export function mapProviderKeyMetadata(row) {
  const publicKey = row.identity_public_key ? Buffer.from(row.identity_public_key) : null;
  return {
    providerId: String(row.provider_id),
    providerKind: String(row.provider_kind),
    identityPublicKey: publicKey ? encodeBase64Url(publicKey) : null,
    keyFingerprint: publicKey ? keyFingerprint(publicKey) : null,
    healthState: String(row.health_state)
  };
}

export class RecoveryProviderService {
  async enrollProviderIdentityKey(trx, { providerId, identityPublicKey }) {
    const normalizedProviderId = parseUuidId(providerId, 'providerId');
    const publicKeyDer = decodeBase64Url(identityPublicKey, 'identityPublicKey');
    let publicKey = null;
    try {
      publicKey = crypto.createPublicKey({ key: publicKeyDer, type: 'spki', format: 'der' });
    } catch (_error) {
      throw new Error('recovery provider identity key must be an Ed25519 SPKI key');
    }
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      throw new Error('recovery provider identity key must be an Ed25519 SPKI key');
    }
    const row = await trx
      .selectFrom('e2ee_recovery_providers')
      .select(['provider_id'])
      .where('provider_id', '=', normalizedProviderId)
      .$call(lockForUpdate)
      .executeTakeFirst();
    if (!row) {
      throw new Error('recovery provider was not found');
    }
    const updated = await trx
      .updateTable('e2ee_recovery_providers')
      .set({
        identity_public_key: publicKeyDer,
        key_fingerprint_sha256: sha256(publicKeyDer),
        updated_at: toDbTimestamp(new Date(), 'updated_at')
      })
      .where('provider_id', '=', normalizedProviderId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return mapProviderKeyMetadata(updated);
  }

  normalizeExternalAssertion(assertion) {
    assertExactAssertionFields(assertion);
    if (assertion.assertionVersion !== RECOVERY_PROVIDER_ASSERTION_VERSION) {
      throw new Error('provider assertion version is not supported');
    }
    const providerKind = requireEnum(assertion.providerKind, PROVIDER_KINDS, 'providerKind');
    const checkKind = requireEnum(assertion.checkKind, CHECK_KINDS, 'checkKind');
    const decision = requireEnum(assertion.decision, EXTERNAL_DECISIONS, 'decision');
    const quorumK = requireNullableSafeInteger(assertion.quorumK, 'quorumK');
    const quorumN = requireNullableSafeInteger(assertion.quorumN, 'quorumN');
    if ((checkKind === 'threshold_quorum' && (quorumK === null || quorumN === null || quorumN < quorumK)) ||
      (checkKind !== 'threshold_quorum' && (quorumK !== null || quorumN !== null))) {
      throw new Error('provider assertion quorum must match checkKind');
    }
    if (assertion.recoveryGeneration !== null && !Number.isSafeInteger(assertion.recoveryGeneration)) {
      throw new Error('recoveryGeneration must be a safe integer or null');
    }
    const evidenceSha256 = decodeFixedBase64Url(assertion.evidenceSha256, 'evidenceSha256', RECOVERY_SHA256_BYTES);
    const nonce = decodeFixedBase64Url(assertion.nonce, 'nonce', RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES);
    const signature = decodeFixedBase64Url(assertion.signature, 'signature', RECOVERY_ED25519_SIGNATURE_BYTES);
    const issuedAt = requireIsoTimestamp(assertion.issuedAt, 'issuedAt');
    const expiresAt = requireIsoTimestamp(assertion.expiresAt, 'expiresAt');
    const now = Date.now();
    const ttlMs = expiresAt - issuedAt;
    if (ttlMs <= 0 || ttlMs > RECOVERY_PROVIDER_ASSERTION_MAX_TTL_MS) {
      throw new Error('provider assertion lifetime is not supported');
    }
    if (issuedAt > now + ASSERTION_ISSUED_AT_SKEW_MS) {
      throw new Error('provider assertion is not yet valid');
    }
    if (expiresAt <= now) {
      throw new Error('provider assertion is expired');
    }
    return {
      assertionVersion: RECOVERY_PROVIDER_ASSERTION_VERSION,
      providerId: parseUuidId(assertion.providerId, 'providerId'),
      providerKind,
      checkKind,
      serverProfileId: parseServerProfileId(assertion.serverProfileId, 'serverProfileId'),
      userId: parseBetterAuthId(assertion.userId, 'userId'),
      recordId: parseUuidId(assertion.recordId, 'recordId'),
      recoveryGeneration: assertion.recoveryGeneration,
      decision,
      quorumK,
      quorumN,
      evidenceSha256: encodeBase64Url(evidenceSha256),
      nonce: encodeBase64Url(nonce),
      issuedAt: requireString(assertion.issuedAt, 'issuedAt'),
      expiresAt: requireString(assertion.expiresAt, 'expiresAt'),
      signature: encodeBase64Url(signature)
    };
  }

  verifyAssertion(assertion, publicKeyDer) {
    if (!assertion || typeof assertion !== 'object' || Array.isArray(assertion)) {
      throw new Error('provider assertion must be an object');
    }
    if (assertion.assertionVersion !== RECOVERY_PROVIDER_ASSERTION_VERSION) {
      throw new Error('provider assertion version is not supported');
    }
    const signature = decodeBase64Url(assertion.signature, 'signature');
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(publicKeyDer),
      type: 'spki',
      format: 'der'
    });
    const verified = crypto.verify(
      null,
      Buffer.from(stableRecoveryProviderAssertionPayload(assertion), 'utf8'),
      publicKey,
      signature
    );
    if (!verified) {
      throw new Error('provider assertion signature is invalid');
    }
    if (Date.parse(assertion.expiresAt) <= Date.now()) {
      throw new Error('provider assertion is expired');
    }
    return true;
  }
}

export const recoveryProviderService = new RecoveryProviderService();

export default recoveryProviderService;

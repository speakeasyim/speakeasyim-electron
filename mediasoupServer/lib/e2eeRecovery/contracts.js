import { parseUuidId as requireUuid, parseServerProfileId } from '../../../shared/idFamilyContract.mjs';
import { isPostgres, isSqlite } from '../kyselyDb.js';
import {
  E2EE_CIPHERSUITE,
  E2EE_MLS_PROTOCOL_VERSION,
  E2EE_PROTOCOL,
  getServerProfileId
} from '../e2eeServerProfileDb.js';
import {
  RECOVERY_OPAQUE_BINARY_BYTES,
  RECOVERY_OPAQUE_CREDENTIAL_IDENTIFIER_BYTES,
  RECOVERY_SHA256_BYTES
} from '../../../shared/e2eeRecoveryBinaryContract.mjs';

export {
  RECOVERY_BACKUP_NONCE_BYTES,
  RECOVERY_ED25519_SIGNATURE_BYTES,
  RECOVERY_HISTORY_NONCE_BYTES,
  RECOVERY_HISTORY_MAX_BATCH_ROWS,
  RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES,
  RECOVERY_HISTORY_MAX_BATCH_CIPHERTEXT_BYTES,
  RECOVERY_HISTORY_MAX_COVERAGE_IDS,
  RECOVERY_HISTORY_MAX_PAGE_ROWS,
  RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES,
  RECOVERY_OPAQUE_BINARY_BYTES,
  RECOVERY_OPAQUE_CREDENTIAL_IDENTIFIER_BYTES,
  RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES,
  RECOVERY_SHA256_BYTES
} from '../../../shared/e2eeRecoveryBinaryContract.mjs';

export const E2EE_RECOVERY_PROTOCOL = 'speakeasy-recovery-v1';
export const E2EE_RECOVERY_BACKUP_PAYLOAD_VERSION = 'speakeasy-recovery-payload-v1';

export const RECOVERY_MODES = new Set(['disabled', 'software_only', 'threshold', 'hardware_enclave', 'external_helper']);
export const OFFERED_RECOVERY_MODES = new Set(['software_only']);
export const ACTIVE_RECOVERY_MODES = new Set(['software_only', 'threshold', 'hardware_enclave', 'external_helper']);
// Provider trust requires a pinned key fingerprint.
export const PROVIDER_TRUST_MODES = new Set(['pinned_key']);
export const RECOVERY_PROVIDER_KIND_MODES = Object.freeze({
  threshold_coordinator: 'threshold',
  hardware_enclave: 'hardware_enclave',
  official_helper: 'external_helper',
  custom_helper: 'external_helper'
});
export const SECRET_KINDS = new Set(['pin', 'passphrase']);
export const FAILURE_POLICIES = new Set(['timed_backoff']);
export const AUTH_GATES = new Set(['account_plus_recovery_secret', 'recovery_secret_only']);
export const IDENTITY_KEY_MODES = new Set(['preserve_user_key', 'rotate_user_key']);
export const ROTATION_ACCESS_BEHAVIORS = new Set(['require_readd', 'restore_then_rekey']);
export const CONSENT_KINDS = new Set(['policy_weakening', 'provider_identity_rotation']);
export const CONSENT_STATES = new Set(['pending', 'accepted', 'rejected']);
export const ACCOUNT_LIFECYCLE_EVENTS = new Set(['account_deletion']);
export const ACCOUNT_CLEANUP_POLICIES = new Set(['immediate_purge', 'grace_period_purge']);
export const ADMIN_APPROVAL_STATES = new Set(['approved', 'revoked']);
export const PROVIDER_CHECK_KINDS = new Set(['threshold_quorum', 'enclave_attestation', 'external_helper_authorization']);
export const PROVIDER_CHECK_STATES = new Set(['approved', 'warning_overridden', 'rejected']);
export const SECRET_FORMATS = new Set(['digits', 'text']);
// TTL of the single-use token minted by an accepted OPAQUE recovery login.
export const RECOVERY_SECRET_LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const RECOVERY_LOGIN_TOKEN_PURPOSE = 'recovery-secret-login';
export const RECOVERY_OPAQUE_LOGIN_SESSION_TTL_MS = 15 * 60 * 1000;
export const DUMMY_RECOVERY_FAILURE_POLICY = 'timed_backoff';
const RECOVERY_POLICY_REFERENCE_DATA_ERROR_PREFIX =
  'E2EE recovery policy reference data missing/invalid - server misconfigured';
const BASE_CONTRACT_FIELDS = Object.freeze([
  'serverProfileId',
  'protocol',
  'ciphersuite',
  'mlsProtocolVersion'
]);
export const GET_RECOVERY_METADATA_FIELDS = Object.freeze(BASE_CONTRACT_FIELDS);
export const START_RECOVERY_REGISTRATION_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recoveryMode',
  'providerId',
  'providerTrust',
  'secretKind',
  'failurePolicy',
  'authGate',
  'identityKeyMode',
  'rotationAccessBehavior',
  'backupQuotaBytes',
  'registrationRequest',
  'opaqueCredentialIdentifier',
  'setupDeviceId'
]);
export const FINISH_RECOVERY_REGISTRATION_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'registrationSessionId',
  'registrationUpload'
]);
export const START_RECOVERY_LOGIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recordId',
  'credentialRequest'
]);
export const FINISH_RECOVERY_LOGIN_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'loginSessionId',
  'credentialFinalization'
]);
export const UPLOAD_RECOVERY_BACKUP_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recordId',
  'recoveryGeneration',
  'recoveryMode',
  'backupCiphertext',
  'ciphertextSha256',
  'backupNonce',
  'aadSha256',
  'signedByDeviceId',
  'backupSignature'
]);
export const FETCH_RECOVERY_BACKUP_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recordId',
  'recoveryLoginToken'
]);
export const UPLOAD_RECOVERY_HISTORY_FIELDS = Object.freeze([...BASE_CONTRACT_FIELDS, 'recordId', 'roomId', 'signedByDeviceId', 'records', 'uploadSignature']);
export const RECOVERY_HISTORY_UPLOAD_RECORD_FIELDS = Object.freeze(['eventId', 'nonce', 'ciphertext', 'ciphertextSha256']);
export const GET_RECOVERY_HISTORY_COVERAGE_FIELDS = Object.freeze([...BASE_CONTRACT_FIELDS, 'recordId', 'roomId', 'eventIds']);
export const GET_RECOVERY_HISTORY_PAGE_FIELDS = Object.freeze([...BASE_CONTRACT_FIELDS, 'recordId', 'requestingDeviceId', 'afterEventId', 'limit', 'pageSignature']);
export const SETTLE_RECOVERY_HISTORY_RESTORE_FIELDS = Object.freeze([...BASE_CONTRACT_FIELDS, 'recordId', 'requestingDeviceId', 'settlementSignature']);
export const RECOVERY_HISTORY_SETTLEMENT_SIGNATURE_FIELDS = Object.freeze(['recoveryProtocol', 'serverProfileId', 'userId', 'recordId', 'requestingDeviceId', 'operation']);
export const RECOVERY_HISTORY_UPLOAD_SIGNATURE_FIELDS = Object.freeze(['recoveryProtocol', 'serverProfileId', 'userId', 'recordId', 'roomId', 'rows']);
export const RECOVERY_HISTORY_PAGE_SIGNATURE_FIELDS = Object.freeze(['recoveryProtocol', 'serverProfileId', 'userId', 'recordId', 'requestingDeviceId', 'afterEventId', 'limit']);
export const RECOVERY_HISTORY_OUTCOMES = Object.freeze({ STORED: 'stored', OK: 'ok', PARTIAL: 'partial', RECORD_INACTIVE: 'record-inactive' });
export const RECOVERY_HISTORY_ROW_STATUSES = Object.freeze({ STORED: 'stored', EXISTS: 'exists', UNAVAILABLE: 'unavailable', QUOTA: 'quota' });
// The exact envelope the worker feeds to AES-GCM as associated data,
// so the server can recompute aadSha256 instead of trusting the client's digest.
export const RECOVERY_BACKUP_AAD_FIELDS = Object.freeze([
  'recoveryProtocol',
  'serverProfileId',
  'recordId',
  'recoveryGeneration',
  'recoveryMode',
  'backupNonce'
]);
// The canonical envelope the uploading device signs with its identity key.
export const RECOVERY_BACKUP_UPLOAD_SIGNATURE_FIELDS = Object.freeze([
  'recoveryProtocol',
  'serverProfileId',
  'userId',
  'recordId',
  'recoveryGeneration',
  'recoveryMode',
  'backupNonce',
  'ciphertextSha256',
  'aadSha256'
]);
export const SUBMIT_RECOVERY_CONSENT_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'consentId',
  'consentState'
]);
export const CREATE_THRESHOLD_RECOVERY_REQUEST_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recordId',
  'requestedApprovalTtlHours'
]);
export const SUBMIT_THRESHOLD_RECOVERY_APPROVAL_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'requestId',
  'approvalState'
]);
export const SUBMIT_RECOVERY_PROVIDER_CHECK_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recordId',
  'providerAssertion'
]);
export const SUBMIT_RECOVERY_PROVIDER_WARNING_OVERRIDE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recordId',
  'evidenceSha256'
]);
export const REGISTER_RECOVERED_DEVICE_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'recordId',
  'recoveryGeneration',
  'recoveryLoginToken',
  'device',
  'rootDelegationCertificate',
  'untrustDeviceIds'
]);
export const UPDATE_RECOVERY_ADMIN_POLICY_FIELDS = Object.freeze([
  'defaultMode',
  'defaultProviderId',
  'defaultProviderTrust',
  'defaultSecretKind',
  'defaultFailurePolicy',
  'defaultAuthGate',
  'defaultIdentityKeyMode',
  'defaultRotationAccessBehavior',
  'maxBackupBytes',
  'maxRetainedGenerations',
  'thresholdK',
  'thresholdN',
  'allowedFailurePolicies',
  'thresholdApprovalTtlHoursOptions',
  'defaultThresholdApprovalTtlHours',
  'allowedModes',
  'allowedSecretPolicies'
]);
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export function assertRecoveryPersistenceReady() {
  if (!isPostgres() && !isSqlite()) {
    throw new Error('E2EE recovery persistence requires DB_TYPE=postgres or DB_TYPE=sqlite.');
  }
}

export function recoveryModeForProviderKind(providerKind) {
  if (!Object.hasOwn(RECOVERY_PROVIDER_KIND_MODES, providerKind)) {
    throw new Error('recovery provider kind is not supported');
  }
  return RECOVERY_PROVIDER_KIND_MODES[providerKind];
}

export function recoveryReferenceDataError(message) {
  return new Error(`${RECOVERY_POLICY_REFERENCE_DATA_ERROR_PREFIX}: ${message}`);
}

// `of` names the table/alias to lock, mirroring e2eeDeviceCredentialDb.lockForUpdate.
// It is required whenever the select carries an outer join: Postgres rejects a
// bare FOR UPDATE against the nullable side of one.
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
  const normalized = value;
  if (!normalized) {
    throw new Error(`${fieldName} is required`);
  }
  return normalized;
}

export { requireUuid };

export function requireNullableUuid(value, fieldName) {
  if (value === null) {
    return null;
  }
  return requireUuid(value, fieldName);
}

export function requireSafeInteger(value, fieldName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${fieldName} must be a safe integer`);
  }
  return value;
}

export function requireNullableSafeInteger(value, fieldName, options = {}) {
  if (value === null) {
    return null;
  }
  return requireSafeInteger(value, fieldName, options);
}

export function requireEnum(value, allowedValues, fieldName) {
  const normalized = requireString(value, fieldName);
  if (!allowedValues.has(normalized)) {
    throw new Error(`${fieldName} is not supported`);
  }
  return normalized;
}

export function decodeBase64Url(fieldName, value, { minBytes, maxBytes }) {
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
    throw new Error(`${fieldName} exceeds ${maxBytes} bytes`);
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
  return Buffer.from(value).toString('base64url');
}

export function requireWasmBase64Url(value, fieldName, limits) {
  return encodeBase64Url(decodeBase64Url(fieldName, value, limits));
}

export function decodeSha256(fieldName, value) {
  return decodeBase64Url(fieldName, value, {
    minBytes: RECOVERY_SHA256_BYTES,
    maxBytes: RECOVERY_SHA256_BYTES
  });
}

export function opaqueBinaryLimits(fieldName) {
  const bytes = RECOVERY_OPAQUE_BINARY_BYTES[fieldName];
  if (!Number.isSafeInteger(bytes)) {
    throw new Error(`${fieldName} OPAQUE binary contract is invalid`);
  }
  return { minBytes: bytes, maxBytes: bytes };
}

export function opaqueCredentialIdentifierLimits() {
  return { ...RECOVERY_OPAQUE_CREDENTIAL_IDENTIFIER_BYTES };
}

export async function normalizeBaseContract(data, fields, label) {
  assertExactObject(data, fields, label);
  const serverProfileId = parseServerProfileId(data.serverProfileId, 'serverProfileId');
  const actualServerProfileId = await getServerProfileId();
  if (serverProfileId !== actualServerProfileId) {
    throw new Error('serverProfileId does not match this server');
  }
  if (data.protocol !== E2EE_PROTOCOL) {
    throw new Error('protocol is not supported');
  }
  if (data.ciphersuite !== E2EE_CIPHERSUITE) {
    throw new Error('ciphersuite is not supported');
  }
  if (data.mlsProtocolVersion !== E2EE_MLS_PROTOCOL_VERSION) {
    throw new Error('mlsProtocolVersion is not supported');
  }
  return { serverProfileId };
}

import { assertDeviceCredentialIds } from '../../../shared/e2eeIdentityIdContract.mjs';
import { parseUuidId as requireUuid, parseUuidId, parseBetterAuthId, parseServerProfileId, parseBase64UrlId } from '../../../shared/idFamilyContract.mjs';
import { ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS } from '../../../shared/e2eeDeliveryContract.mjs';
import { E2EE_PROTOCOL } from '../e2eeServerProfileDb.js';
import { createCodedError } from './transactionInfra.js';
import crypto from 'crypto';
import {
  isoTimestamp as persistedIsoTimestamp,
  toDbTimestamp
} from '../serverDateTime.js';

export const SETTLED_ATTEMPT_PREPARED_CONTEXT = Object.freeze({});

export const GROUP_CONTEXT_VERSION = 'speakeasy-room-conversation-mls-v2';
export const ROOM_CONVERSATION_TYPES = new Set(['text', 'voice']);
export const MLS_IDENTITY_AUTHORITY_TRUST_STATES = new Set([
  'trusted',
  'replacement_pending',
  'revocation_pending',
  'revoked'
]);
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const ROOM_SECURITY_NOTICE_DISPLAY_NAME_MAX_LENGTH = 120;
const GROUP_CONTEXT_FIELDS = Object.freeze([
  'extensionVersion',
  'serverProfileId',
  'roomId',
  'mlsGroupId',
  'conversationType',
  'admissionAuthorizationRequired',
  'historyTransferEnabled'
]);
const AUTHENTICATED_DATA_FIELDS = Object.freeze([
  'protocol',
  'serverProfileId',
  'roomId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'eventKind',
  'senderUserId',
  'senderDeviceId',
  'clientEventId',
  'createdAt'
]);
const APPLICATION_AUTHENTICATED_DATA_FIELDS = Object.freeze([
  'protocol',
  'serverProfileId',
  'roomId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'eventKind',
  'visibleEventType',
  'visibleTargetEventId',
  'visibleTargetAttachmentId',
  'senderUserId',
  'senderDeviceId',
  'clientEventId',
  'createdAt'
]);
const OWNER_ROLE_TRANSITION_AUTHENTICATED_DATA_FIELDS = Object.freeze([
  'protocol',
  'operationKind',
  'serverProfileId',
  'roomId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'eventKind',
  'priorOwnerUserId',
  'priorOwnerDeviceId',
  'priorOwnerMembershipGeneration',
  'priorOwnerRoleEpoch',
  'successorUserId',
  'nextOwnerRoleEpoch',
  'priorTransitionHash',
  'nonce',
  'issuedAt',
  'expiresAt'
]);
const DEVICE_CREDENTIAL_DTO_FIELDS = Object.freeze([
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
const IDENTITY_AUTHORITY_FIELDS = Object.freeze([
  'serverProfileId',
  'roomId',
  'revokedDeviceIds',
  'revokedCertificates',
  'devices'
]);
const IDENTITY_AUTHORITY_DEVICE_FIELDS = Object.freeze([
  'userId',
  'deviceId',
  'credential',
  'deviceSigningPublicKey',
  'userIdentityPublicKey',
  'userIdentityGeneration',
  'trustState'
]);
const PREPARED_CONTEXT_FIELDS = Object.freeze([
  'groupContext',
  'identityAuthority',
  'users'
]);
const PREPARED_CONTEXT_USER_FIELDS = Object.freeze([
  'userId',
  'userIdentityPublicKey',
  'devices'
]);
const PREPARED_CONTEXT_USER_DEVICE_FIELDS = Object.freeze([
  'deviceId',
  'credential'
]);

export function compareCanonicalStrings(left, right) {
  const normalizedLeft = String(left);
  const normalizedRight = String(right);
  if (normalizedLeft === normalizedRight) {
    return 0;
  }
  return normalizedLeft < normalizedRight ? -1 : 1;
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

export function requireBoolean(value, fieldName) {
  if (typeof value !== 'boolean') {
    throw new Error(`${fieldName} must be a boolean`);
  }
  return value;
}

export function requireSecurityNoticeDisplayName(value, fieldName) {
  const normalized = requireString(value, fieldName);
  if (normalized.length > ROOM_SECURITY_NOTICE_DISPLAY_NAME_MAX_LENGTH) {
    throw new Error(`${fieldName} must be at most ${ROOM_SECURITY_NOTICE_DISPLAY_NAME_MAX_LENGTH} characters`);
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

export function requireNullableString(value, fieldName) {
  if (value === null) {
    return null;
  }
  return requireString(value, fieldName);
}

export const E2EE_BASE64URL_MAX_DECODED_BYTES = 1_000_000;

export function decodeBase64Url(
  fieldName,
  value,
  maxBytes = E2EE_BASE64URL_MAX_DECODED_BYTES,
  oversizeCode = 'E2EE_BINARY_TOO_LARGE'
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError(`${fieldName} decoded byte limit must be a positive safe integer`);
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${fieldName} is required`);
  }
  if (value.length > Math.ceil(maxBytes * 4 / 3)) {
    throw createCodedError(oversizeCode, `${fieldName} exceeds the ${maxBytes} byte binary limit`);
  }
  if (value.includes('=') || !BASE64URL_PATTERN.test(value)) {
    throw new Error(`${fieldName} must be unpadded base64url`);
  }
  const buffer = Buffer.from(value, 'base64url');
  if (buffer.length === 0 || buffer.length > maxBytes || buffer.toString('base64url') !== value) {
    throw new Error(`${fieldName} must be canonical base64url`);
  }
  return buffer;
}

export function requireBase64Url(value, fieldName, maxBytes = E2EE_BASE64URL_MAX_DECODED_BYTES) {
  decodeBase64Url(fieldName, value, maxBytes);
  return value;
}

// Every encrypted-room send path must bound its opaque payload fields.
// Without this the server stores whatever the client sends and then relays it,
// so one oversized event denies the whole room (the relayed frame exceeds the
// client ingress guard) and permanently occupies the page byte budget.
export function requireBoundedBase64Url(value, fieldName, maxBytes) {
  decodeBase64Url(fieldName, value, maxBytes, 'E2EE_EVENT_PAYLOAD_TOO_LARGE');
  return value;
}

export function requireNullableBase64Url(value, fieldName, maxBytes = E2EE_BASE64URL_MAX_DECODED_BYTES) {
  if (value === null) {
    return null;
  }
  return requireBase64Url(value, fieldName, maxBytes);
}

export function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64url');
}

export function canonicalObject(value, fields, label) {
  assertPlainObject(value, label);
  const expected = new Set(fields);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) {
      throw new Error(`${label}.${key} is not supported`);
    }
  }
  for (const key of fields) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new Error(`${label}.${key} is required`);
    }
  }
  return Object.fromEntries(fields.map((field) => [field, value[field]]));
}

export function fromJsonColumn(value, label) {
  if (typeof value === 'string') {
    const parsed = JSON.parse(value);
    assertPlainObject(parsed, label);
    return parsed;
  }
  assertPlainObject(value, label);
  return value;
}

export function fromJsonValueColumn(value, label) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      throw new Error(`${label} is invalid JSON: ${error.message}`);
    }
  }
  return value;
}

export function sortedObjectKeys(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return '(not-object)';
  }
  const keys = Object.keys(value).sort();
  return keys.length ? keys.join(',') : '(empty)';
}

export function isoTimestamp(value, fieldName) {
  const normalized = requireString(value, fieldName);
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${fieldName} must be an ISO timestamp`);
  }
  return new Date(parsed).toISOString();
}

export function sha256Base64Url(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('base64url');
}

export function canonicalJsonBuffer(value, fields, label) {
  assertExactObject(value, fields, label);
  const ordered = {};
  for (const field of fields) {
    ordered[field] = value[field];
  }
  return Buffer.from(JSON.stringify(ordered), 'utf8');
}

export function canonicalDeviceCredentialDto(credential) {
  assertDeviceCredentialIds(credential);
  const dto = {};
  for (const field of DEVICE_CREDENTIAL_DTO_FIELDS) {
    dto[field] = credential[field];
  }
  assertExactObject(dto, DEVICE_CREDENTIAL_DTO_FIELDS, 'device credential DTO');
  return dto;
}

export function normalizeGroupContext(groupContext, { serverProfileId, roomId, mlsGroupId }, label = 'groupContext') {
  assertExactObject(groupContext, GROUP_CONTEXT_FIELDS, label);
  const normalized = {
    extensionVersion: requireString(groupContext.extensionVersion, `${label}.extensionVersion`),
    serverProfileId: parseServerProfileId(groupContext.serverProfileId, `${label}.serverProfileId`),
    roomId: requireUuid(groupContext.roomId, `${label}.roomId`),
    mlsGroupId: parseBase64UrlId(groupContext.mlsGroupId, `${label}.mlsGroupId`),
    conversationType: requireString(groupContext.conversationType, `${label}.conversationType`),
    admissionAuthorizationRequired: requireBoolean(
      groupContext.admissionAuthorizationRequired,
      `${label}.admissionAuthorizationRequired`
    ),
    historyTransferEnabled: requireBoolean(
      groupContext.historyTransferEnabled,
      `${label}.historyTransferEnabled`
    )
  };
  if (normalized.extensionVersion !== GROUP_CONTEXT_VERSION) {
    throw new Error(`${label}.extensionVersion is not supported`);
  }
  if (normalized.serverProfileId !== serverProfileId) {
    throw new Error(`${label}.serverProfileId does not match`);
  }
  if (normalized.roomId !== roomId) {
    throw new Error(`${label}.roomId does not match`);
  }
  if (normalized.mlsGroupId !== mlsGroupId) {
    throw new Error(`${label}.mlsGroupId does not match`);
  }
  if (!ROOM_CONVERSATION_TYPES.has(normalized.conversationType)) {
    throw new Error(`${label}.conversationType is not supported`);
  }
  return normalized;
}

export function normalizeDeviceCredentialDto(credential, label) {
  assertDeviceCredentialIds(credential);
  assertExactObject(credential, DEVICE_CREDENTIAL_DTO_FIELDS, label);
  return {
    credentialVersion: requireString(credential.credentialVersion, `${label}.credentialVersion`),
    serverProfileId: parseServerProfileId(credential.serverProfileId, `${label}.serverProfileId`),
    userId: parseBetterAuthId(credential.userId, `${label}.userId`),
    userIdentityPublicKey: requireString(credential.userIdentityPublicKey, `${label}.userIdentityPublicKey`),
    userIdentityGeneration: requireSafeInteger(credential.userIdentityGeneration, `${label}.userIdentityGeneration`),
    deviceId: requireUuid(credential.deviceId, `${label}.deviceId`),
    deviceIdentityPublicKey: requireString(credential.deviceIdentityPublicKey, `${label}.deviceIdentityPublicKey`),
    deviceLabel: requireString(credential.deviceLabel, `${label}.deviceLabel`),
    createdAt: isoTimestamp(credential.createdAt, `${label}.createdAt`),
    issuerCertificateChain: normalizeCredentialIssuerChain(
      credential.issuerCertificateChain,
      `${label}.issuerCertificateChain`
    ),
    deviceSignatureByUserIdentityKey: requireString(
      credential.deviceSignatureByUserIdentityKey,
      `${label}.deviceSignatureByUserIdentityKey`
    )
  };
}

export function normalizeCredentialIssuerChain(value, label) {
  if (!Array.isArray(value) || value.length > 1) {
    throw new Error(`${label} must be an array of zero or one certificates`);
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${label}[${index}] must be an object`);
    }
    if (!entry.certificate || typeof entry.certificate !== 'object' || Array.isArray(entry.certificate)) {
      throw new Error(`${label}[${index}].certificate must be an object`);
    }
    return {
      certificate: entry.certificate,
      signature: requireString(entry.signature, `${label}[${index}].signature`)
    };
  });
}

export function normalizeIdentityAuthority(identityAuthority, { serverProfileId, roomId }) {
  assertExactObject(identityAuthority, IDENTITY_AUTHORITY_FIELDS, 'preparedContext.identityAuthority');
  if (!Array.isArray(identityAuthority.revokedCertificates)) throw new Error('identityAuthority.revokedCertificates must be an array');
  if (!Array.isArray(identityAuthority.revokedDeviceIds)) {
    throw new Error('preparedContext.identityAuthority.revokedDeviceIds must be an array');
  }
  const normalized = {
    serverProfileId: parseServerProfileId(identityAuthority.serverProfileId, 'preparedContext.identityAuthority.serverProfileId'),
    roomId: requireUuid(identityAuthority.roomId, 'preparedContext.identityAuthority.roomId'),
    revokedCertificates: identityAuthority.revokedCertificates.map((entry) => {
      assertExactObject(entry, ['certificateHash', 'revokedAt'], 'revoked certificate');
      return { certificateHash: parseBase64UrlId(entry.certificateHash, 'certificateHash'), revokedAt: persistedIsoTimestamp(entry.revokedAt) };
    }),
    revokedDeviceIds: identityAuthority.revokedDeviceIds.map((deviceId, index) => (
      parseUuidId(deviceId, `preparedContext.identityAuthority.revokedDeviceIds[${index}]`)
    )),
    devices: Array.isArray(identityAuthority.devices) ? identityAuthority.devices.map((device, index) => {
      const label = `preparedContext.identityAuthority.devices[${index}]`;
      assertExactObject(device, IDENTITY_AUTHORITY_DEVICE_FIELDS, label);
      const credential = normalizeDeviceCredentialDto(device.credential, `${label}.credential`);
      const normalizedDevice = {
        userId: parseBetterAuthId(device.userId, `${label}.userId`),
        deviceId: requireUuid(device.deviceId, `${label}.deviceId`),
        credential,
        deviceSigningPublicKey: requireString(device.deviceSigningPublicKey, `${label}.deviceSigningPublicKey`),
        userIdentityPublicKey: requireString(device.userIdentityPublicKey, `${label}.userIdentityPublicKey`),
        userIdentityGeneration: requireSafeInteger(device.userIdentityGeneration, `${label}.userIdentityGeneration`),
        trustState: requireString(device.trustState, `${label}.trustState`)
      };
      if (!MLS_IDENTITY_AUTHORITY_TRUST_STATES.has(normalizedDevice.trustState)) {
        throw new Error(`${label}.trustState is not supported`);
      }
      if (credential.serverProfileId !== serverProfileId) {
        throw new Error(`${label}.credential.serverProfileId does not match identity authority`);
      }
      for (const field of ['userId', 'deviceId', 'userIdentityPublicKey', 'userIdentityGeneration']) {
        if (credential[field] !== normalizedDevice[field]) {
          throw new Error(`${label}.credential.${field} does not match identity authority device`);
        }
      }
      if (credential.deviceIdentityPublicKey !== normalizedDevice.deviceSigningPublicKey) {
        throw new Error(`${label}.credential.deviceIdentityPublicKey does not match deviceSigningPublicKey`);
      }
      return normalizedDevice;
    }) : null
  };
  if (normalized.serverProfileId !== serverProfileId) {
    throw new Error('preparedContext.identityAuthority.serverProfileId does not match');
  }
  if (normalized.roomId !== roomId) {
    throw new Error('preparedContext.identityAuthority.roomId does not match');
  }
  if (!normalized.devices) {
    throw new Error('preparedContext.identityAuthority.devices is required');
  }
  return normalized;
}

export function normalizePreparedContextUser(user, index) {
  const label = `preparedContext.users[${index}]`;
  assertExactObject(user, PREPARED_CONTEXT_USER_FIELDS, label);
  if (!Array.isArray(user.devices)) {
    throw new Error(`${label}.devices is required`);
  }
  return {
    userId: parseBetterAuthId(user.userId, `${label}.userId`),
    userIdentityPublicKey: requireString(user.userIdentityPublicKey, `${label}.userIdentityPublicKey`),
    devices: user.devices.map((device, deviceIndex) => {
      const deviceLabel = `${label}.devices[${deviceIndex}]`;
      assertExactObject(device, PREPARED_CONTEXT_USER_DEVICE_FIELDS, deviceLabel);
      return {
        deviceId: requireUuid(device.deviceId, `${deviceLabel}.deviceId`),
        credential: normalizeDeviceCredentialDto(device.credential, `${deviceLabel}.credential`)
      };
    })
  };
}

export function normalizePreparedRoomConversationContext(preparedContext, { serverProfileId, roomId, mlsGroupId }) {
  assertExactObject(preparedContext, PREPARED_CONTEXT_FIELDS, 'preparedContext');
  if (!Array.isArray(preparedContext.users)) {
    throw new Error('preparedContext.users is required');
  }
  return {
    groupContext: normalizeGroupContext(
      preparedContext.groupContext,
      { serverProfileId, roomId, mlsGroupId },
      'preparedContext.groupContext'
    ),
    identityAuthority: normalizeIdentityAuthority(preparedContext.identityAuthority, { serverProfileId, roomId }),
    users: preparedContext.users.map((user, index) => normalizePreparedContextUser(user, index))
  };
}

function decodeAuthenticatedDataContract(value, expected, {
  fields,
  includeApplicationTargets
}) {
  const encoded = requireBase64Url(value, 'authenticatedData');
  const bytes = decodeBase64Url('authenticatedData', encoded);
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('authenticatedData must decode to canonical JSON');
  }
  assertExactObject(parsed, fields, 'authenticatedData');
  const canonicalBytes = canonicalJsonBuffer(parsed, fields, 'authenticatedData');
  if (!crypto.timingSafeEqual(bytes, canonicalBytes)) {
    throw new Error('authenticatedData must be canonical JSON bytes');
  }
  const normalized = {
    protocol: requireString(parsed.protocol, 'authenticatedData.protocol'),
    serverProfileId: parseServerProfileId(parsed.serverProfileId, 'authenticatedData.serverProfileId'),
    roomId: requireUuid(parsed.roomId, 'authenticatedData.roomId'),
    mlsGroupId: parseBase64UrlId(parsed.mlsGroupId, 'authenticatedData.mlsGroupId'),
    groupSequence: requireSafeInteger(parsed.groupSequence, 'authenticatedData.groupSequence', { min: 1 }),
    epoch: requireSafeInteger(parsed.epoch, 'authenticatedData.epoch'),
    eventKind: requireString(parsed.eventKind, 'authenticatedData.eventKind'),
    ...(includeApplicationTargets
      ? {
        visibleEventType: requireNullableString(parsed.visibleEventType, 'authenticatedData.visibleEventType'),
        visibleTargetEventId: requireNullableSafeInteger(parsed.visibleTargetEventId, 'authenticatedData.visibleTargetEventId'),
        visibleTargetAttachmentId: requireNullableUuid(
          parsed.visibleTargetAttachmentId,
          'authenticatedData.visibleTargetAttachmentId'
        )
      }
      : {}),
    senderUserId: parseBetterAuthId(parsed.senderUserId, 'authenticatedData.senderUserId'),
    senderDeviceId: requireUuid(parsed.senderDeviceId, 'authenticatedData.senderDeviceId'),
    clientEventId: requireUuid(parsed.clientEventId, 'authenticatedData.clientEventId'),
    createdAt: isoTimestamp(parsed.createdAt, 'authenticatedData.createdAt')
  };
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (normalized[key] !== expectedValue) {
      throw new Error(`authenticatedData.${key} does not match`);
    }
  }
  if (normalized.protocol !== E2EE_PROTOCOL) {
    throw new Error('authenticatedData.protocol is not supported');
  }
  return { encoded, bytes, json: normalized };
}

export function decodeAuthenticatedData(value, expected) {
  return decodeAuthenticatedDataContract(value, expected, {
    fields: AUTHENTICATED_DATA_FIELDS,
    includeApplicationTargets: false
  });
}

export function decodeApplicationAuthenticatedData(value, expected) {
  return decodeAuthenticatedDataContract(value, expected, {
    fields: APPLICATION_AUTHENTICATED_DATA_FIELDS,
    includeApplicationTargets: true
  });
}

export function decodeRoomAdmissionAuthenticatedData(value, expected) {
  const encoded = requireBase64Url(value, 'authenticatedData');
  const bytes = decodeBase64Url('authenticatedData', encoded);
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('roomAdmissionAuthenticatedData must decode to canonical JSON');
  }
  assertExactObject(
    parsed,
    ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS,
    'roomAdmissionAuthenticatedData'
  );
  const canonicalBytes = canonicalJsonBuffer(
    parsed,
    ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS,
    'roomAdmissionAuthenticatedData'
  );
  if (!crypto.timingSafeEqual(bytes, canonicalBytes)) {
    throw new Error('roomAdmissionAuthenticatedData must be canonical JSON bytes');
  }
  const normalized = {
    protocol: requireString(parsed.protocol, 'roomAdmissionAuthenticatedData.protocol'),
    serverProfileId: parseServerProfileId(parsed.serverProfileId, 'roomAdmissionAuthenticatedData.serverProfileId'),
    roomId: requireUuid(parsed.roomId, 'roomAdmissionAuthenticatedData.roomId'),
    mlsGroupId: parseBase64UrlId(parsed.mlsGroupId, 'roomAdmissionAuthenticatedData.mlsGroupId'),
    groupSequence: requireSafeInteger(
      parsed.groupSequence,
      'roomAdmissionAuthenticatedData.groupSequence',
      { min: 1 }
    ),
    epoch: requireSafeInteger(parsed.epoch, 'roomAdmissionAuthenticatedData.epoch'),
    eventKind: requireString(parsed.eventKind, 'roomAdmissionAuthenticatedData.eventKind'),
    senderUserId: parseBetterAuthId(parsed.senderUserId, 'roomAdmissionAuthenticatedData.senderUserId'),
    senderDeviceId: requireUuid(parsed.senderDeviceId, 'roomAdmissionAuthenticatedData.senderDeviceId'),
    clientEventId: requireUuid(parsed.clientEventId, 'roomAdmissionAuthenticatedData.clientEventId'),
    admissionAuthorizationId: requireUuid(
      parsed.admissionAuthorizationId,
      'roomAdmissionAuthenticatedData.admissionAuthorizationId'
    ),
    admissionAuthorizationHash: parseBase64UrlId(
      parsed.admissionAuthorizationHash,
      'roomAdmissionAuthenticatedData.admissionAuthorizationHash'
    ),
    createdAt: isoTimestamp(parsed.createdAt, 'roomAdmissionAuthenticatedData.createdAt')
  };
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (normalized[key] !== expectedValue) {
      throw new Error(`roomAdmissionAuthenticatedData.${key} does not match`);
    }
  }
  if (normalized.protocol !== E2EE_PROTOCOL) {
    throw new Error('roomAdmissionAuthenticatedData.protocol is not supported');
  }
  return {
    encoded,
    bytes,
    json: normalized
  };
}

export function decodeOwnerRoleTransitionAuthenticatedData(value, expected) {
  const encoded = requireBase64Url(value, 'authenticatedData');
  const bytes = decodeBase64Url('authenticatedData', encoded);
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('ownerRoleTransitionAuthenticatedData must decode to canonical JSON');
  }
  assertExactObject(
    parsed,
    OWNER_ROLE_TRANSITION_AUTHENTICATED_DATA_FIELDS,
    'ownerRoleTransitionAuthenticatedData'
  );
  const canonicalBytes = canonicalJsonBuffer(
    parsed,
    OWNER_ROLE_TRANSITION_AUTHENTICATED_DATA_FIELDS,
    'ownerRoleTransitionAuthenticatedData'
  );
  if (!crypto.timingSafeEqual(bytes, canonicalBytes)) {
    throw new Error('ownerRoleTransitionAuthenticatedData must be canonical JSON bytes');
  }
  const normalized = {
    protocol: requireString(parsed.protocol, 'ownerRoleTransitionAuthenticatedData.protocol'),
    operationKind: requireString(parsed.operationKind, 'ownerRoleTransitionAuthenticatedData.operationKind'),
    serverProfileId: parseServerProfileId(parsed.serverProfileId, 'ownerRoleTransitionAuthenticatedData.serverProfileId'),
    roomId: requireUuid(parsed.roomId, 'ownerRoleTransitionAuthenticatedData.roomId'),
    mlsGroupId: parseBase64UrlId(parsed.mlsGroupId, 'ownerRoleTransitionAuthenticatedData.mlsGroupId'),
    groupSequence: requireSafeInteger(parsed.groupSequence, 'ownerRoleTransitionAuthenticatedData.groupSequence', { min: 1 }),
    epoch: requireSafeInteger(parsed.epoch, 'ownerRoleTransitionAuthenticatedData.epoch'),
    eventKind: requireString(parsed.eventKind, 'ownerRoleTransitionAuthenticatedData.eventKind'),
    priorOwnerUserId: parseBetterAuthId(parsed.priorOwnerUserId, 'ownerRoleTransitionAuthenticatedData.priorOwnerUserId'),
    priorOwnerDeviceId: requireUuid(parsed.priorOwnerDeviceId, 'ownerRoleTransitionAuthenticatedData.priorOwnerDeviceId'),
    priorOwnerMembershipGeneration: requireSafeInteger(
      parsed.priorOwnerMembershipGeneration,
      'ownerRoleTransitionAuthenticatedData.priorOwnerMembershipGeneration',
      { min: 1 }
    ),
    priorOwnerRoleEpoch: requireSafeInteger(
      parsed.priorOwnerRoleEpoch,
      'ownerRoleTransitionAuthenticatedData.priorOwnerRoleEpoch',
      { min: 1 }
    ),
    successorUserId: parseBetterAuthId(parsed.successorUserId, 'ownerRoleTransitionAuthenticatedData.successorUserId'),
    nextOwnerRoleEpoch: requireSafeInteger(
      parsed.nextOwnerRoleEpoch,
      'ownerRoleTransitionAuthenticatedData.nextOwnerRoleEpoch',
      { min: 2 }
    ),
    priorTransitionHash: requireBase64Url(
      parsed.priorTransitionHash,
      'ownerRoleTransitionAuthenticatedData.priorTransitionHash'
    ),
    nonce: requireUuid(parsed.nonce, 'ownerRoleTransitionAuthenticatedData.nonce'),
    issuedAt: isoTimestamp(parsed.issuedAt, 'ownerRoleTransitionAuthenticatedData.issuedAt'),
    expiresAt: isoTimestamp(parsed.expiresAt, 'ownerRoleTransitionAuthenticatedData.expiresAt')
  };
  for (const [field, expectedValue] of Object.entries(expected)) {
    const actualValue = field === 'senderUserId'
      ? normalized.priorOwnerUserId
      : field === 'senderDeviceId'
        ? normalized.priorOwnerDeviceId
        : field === 'clientEventId'
          ? normalized.nonce
          : normalized[field];
    if (actualValue !== expectedValue) {
      throw new Error(`ownerRoleTransitionAuthenticatedData.${field} does not match`);
    }
  }
  if (
    normalized.protocol !== E2EE_PROTOCOL
    || normalized.operationKind !== 'owner_role_transition_v1'
    || normalized.eventKind !== 'owner_role_transition'
    || normalized.nextOwnerRoleEpoch !== normalized.priorOwnerRoleEpoch + 1
    || normalized.priorOwnerUserId === normalized.successorUserId
  ) {
    throw new Error('ownerRoleTransitionAuthenticatedData operation binding is invalid');
  }
  const issuedAtMs = new Date(normalized.issuedAt).getTime();
  const expiresAtMs = new Date(normalized.expiresAt).getTime();
  if (
    expiresAtMs <= issuedAtMs
    || expiresAtMs - issuedAtMs > 5 * 60 * 1000
    || expiresAtMs <= Date.now()
  ) {
    throw new Error('ownerRoleTransitionAuthenticatedData validity window is invalid');
  }
  return {
    encoded,
    bytes,
    transition: normalized,
    json: {
      protocol: normalized.protocol,
      serverProfileId: normalized.serverProfileId,
      roomId: normalized.roomId,
      mlsGroupId: normalized.mlsGroupId,
      groupSequence: normalized.groupSequence,
      epoch: normalized.epoch,
      eventKind: normalized.eventKind,
      senderUserId: normalized.priorOwnerUserId,
      senderDeviceId: normalized.priorOwnerDeviceId,
      clientEventId: normalized.nonce,
      createdAt: normalized.issuedAt
    }
  };
}

export function createAuthenticatedData(expected) {
  const createdAtForDb = toDbTimestamp(new Date(), 'authenticatedData.createdAt');
  const json = {
    protocol: E2EE_PROTOCOL,
    serverProfileId: expected.serverProfileId,
    roomId: expected.roomId,
    mlsGroupId: expected.mlsGroupId,
    groupSequence: expected.groupSequence,
    epoch: expected.epoch,
    eventKind: expected.eventKind,
    senderUserId: expected.senderUserId,
    senderDeviceId: expected.senderDeviceId,
    clientEventId: expected.clientEventId,
    createdAt: persistedIsoTimestamp(createdAtForDb, 'authenticatedData.createdAt')
  };
  const bytes = canonicalJsonBuffer(json, AUTHENTICATED_DATA_FIELDS, 'authenticatedData');
  return {
    encoded: encodeBase64Url(bytes),
    bytes,
    json
  };
}

export function createRoomAdmissionAuthenticatedData(expected) {
  const createdAtForDb = toDbTimestamp(new Date(), 'roomAdmissionAuthenticatedData.createdAt');
  const json = {
    protocol: E2EE_PROTOCOL,
    serverProfileId: expected.serverProfileId,
    roomId: expected.roomId,
    mlsGroupId: expected.mlsGroupId,
    groupSequence: expected.groupSequence,
    epoch: expected.epoch,
    eventKind: expected.eventKind,
    senderUserId: expected.senderUserId,
    senderDeviceId: expected.senderDeviceId,
    clientEventId: expected.clientEventId,
    admissionAuthorizationId: expected.admissionAuthorizationId,
    admissionAuthorizationHash: expected.admissionAuthorizationHash,
    createdAt: persistedIsoTimestamp(createdAtForDb, 'roomAdmissionAuthenticatedData.createdAt')
  };
  const bytes = canonicalJsonBuffer(
    json,
    ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS,
    'roomAdmissionAuthenticatedData'
  );
  return {
    encoded: encodeBase64Url(bytes),
    bytes,
    json
  };
}

export function normalizeObservedMembers(members, label) {
  if (!Array.isArray(members) || members.length === 0) {
    throw new Error(`${label}.members is required`);
  }
  const seenDevices = new Set();
  const seenLeafIndexes = new Set();
  return members.map((member, index) => {
    assertExactObject(member, ['deviceId', 'userId', 'leafIndex'], `${label}.members[${index}]`);
    const deviceId = requireUuid(member.deviceId, `${label}.members[${index}].deviceId`);
    const userId = parseBetterAuthId(member.userId, `${label}.members[${index}].userId`);
    const leafIndex = requireSafeInteger(member.leafIndex, `${label}.members[${index}].leafIndex`);
    if (seenDevices.has(deviceId)) {
      throw new Error(`${label}.members deviceId values must be unique`);
    }
    if (seenLeafIndexes.has(leafIndex)) {
      throw new Error(`${label}.members leafIndex values must be unique`);
    }
    seenDevices.add(deviceId);
    seenLeafIndexes.add(leafIndex);
    return { deviceId, userId, leafIndex };
  }).sort((left, right) => left.leafIndex - right.leafIndex);
}

const USER_VISIBLE_APPLICATION_EVENT_KINDS = new Set(['application']);

const PROTOCOL_CONTROL_EVENT_KINDS = new Set(['history_request', 'history_grant', 'owner_role_transition']);
const ROOM_CATCH_UP_EVENT_KINDS = new Set(['mls_commit', ...USER_VISIBLE_APPLICATION_EVENT_KINDS, ...PROTOCOL_CONTROL_EVENT_KINDS]);

const ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT = 'identity_replacement_room_rekey';

const ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS = Object.freeze([
  'version',
  'serverProfileId',
  'roomId',
  'mlsGroupId',
  'noticeKind',
  'replacementId',
  'actorUserId',
  'actorDeviceId',
  'actorDisplayName',
  'affectedUserId',
  'affectedDeviceId',
  'userIdentityGeneration',
  'visibleNotice',
  'createdAt'
]);

function compareAuthorityDevices(left, right) {
  const userComparison = compareCanonicalStrings(left.userId, right.userId);
  return userComparison === 0
    ? compareCanonicalStrings(left.deviceId, right.deviceId)
    : userComparison;
}

const BASE_CONTRACT_FIELDS = Object.freeze([
  'serverProfileId',
  'protocol',
  'ciphersuite',
  'mlsProtocolVersion'
]);

const SEND_EVENT_FIELDS = Object.freeze([
  ...BASE_CONTRACT_FIELDS,
  'roomId',
  'mlsGroupId',
  'groupSequence',
  'epoch',
  'eventKind',
  'visibleEventType',
  'visibleTargetEventId',
  'senderDeviceId',
  'recipientDeviceId',
  'clientEventId',
  'mlsMessage',
  'authenticatedData'
]);

const SEND_APPLICATION_EVENT_FIELDS = Object.freeze([
  ...SEND_EVENT_FIELDS,
  'visibleTargetAttachmentId',
  'reservationId'
]);

function sameBytes(left, right) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right)) === 0;
}

function deliveryMembershipGeneration(access) {
  return access?.policy?.roomIsPrivate === true ? Number(access.policy.membershipGeneration) : null;
}

function requireCurrentPrivateRoomMembershipGeneration(access, persistedGeneration, surface) {
  const currentGeneration = deliveryMembershipGeneration(access);
  if (currentGeneration === null) {
    if (persistedGeneration !== null && persistedGeneration !== undefined) {
      throw new Error(`${surface} has private-room membershipGeneration for non-private access`);
    }
    return null;
  }
  if (!Number.isSafeInteger(currentGeneration) || currentGeneration < 1) {
    throw new Error(`${surface} current private-room access requires membershipGeneration`);
  }
  if (persistedGeneration === null || persistedGeneration === undefined) {
    throw new Error(`${surface} persisted private-room capability requires membershipGeneration`);
  }
  const expectedGeneration = Number(persistedGeneration);
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
    throw new Error(`${surface} persisted private-room capability has invalid membershipGeneration`);
  }
  if (expectedGeneration !== currentGeneration) {
    throw createCodedError('E2EE_PRIVATE_ROOM_GENERATION_STALE', `${surface} private-room membership generation is stale`);
  }
  return currentGeneration;
}

function buffersEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

export {
  USER_VISIBLE_APPLICATION_EVENT_KINDS,
  PROTOCOL_CONTROL_EVENT_KINDS,
  ROOM_CATCH_UP_EVENT_KINDS,
  ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT,
  ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS,
  compareAuthorityDevices,
  BASE_CONTRACT_FIELDS,
  SEND_EVENT_FIELDS,
  SEND_APPLICATION_EVENT_FIELDS,
  sameBytes,
  deliveryMembershipGeneration,
  requireCurrentPrivateRoomMembershipGeneration,
  buffersEqual
};

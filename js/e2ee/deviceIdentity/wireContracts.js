import { DEVICE_LINK_DECISION_FIELDS, assertDeviceLinkDecision } from '../../../shared/socketClientIdContract.mjs';

export const PENDING_REVOCATION_ROOM_UNFINISHED_CODE = 'E2EE_DEVICE_REVOCATION_ROOM_UNFINISHED';

export const E2EE_PROTOCOL = 'speakeasy-e2ee-v1';
export const E2EE_MLS_PROTOCOL_VERSION = 'mls-1.0';
export const E2EE_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';

export const SERVER_PROFILE_READY_FIELDS = Object.freeze([
    'accountAccessMode',
    'protocol',
    'serverProfileId',
    'ciphersuite',
    'mlsProtocolVersion',
    'userId'
]);
export const SERVER_PROFILE_READY_EVENT_FIELDS = Object.freeze([
    ...SERVER_PROFILE_READY_FIELDS,
    'clientProfileId',
    'connectionGeneration'
]);
export const CREATE_DEVICE_OUTPUT_FIELDS = Object.freeze([
    'deviceId',
    'userId',
    'credential',
    'devicePublicKey',
    'userRootPublicKey',
    'rootDelegationCertificate',
    'hpkePublicKey',
    'ciphersuite',
    'protocolVersion'
]);
export const DEVICE_CREDENTIAL_FIELDS = Object.freeze([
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
export const DEVICE_STATE_FIELDS = Object.freeze([
    'pendingIdentityReplacement',
    'serverProfileId',
    'activeUserIdentityRoot',
    'trustedDevices',
    'pendingLinkRequests'
]);
export const ACTIVE_USER_IDENTITY_ROOT_FIELDS = Object.freeze([
    'userId',
    'serverProfileId',
    'rootPublicKey',
    'generation',
    'activatedByDeviceId',
    'activatedAt',
    'createdAt'
]);
export const SEND_READINESS_INPUT_FIELDS = Object.freeze([
    'roomId'
]);
export const REGISTER_FIRST_DEVICE_FIELDS = Object.freeze([
    'serverProfileId',
    'outcome',
    'device'
]);
export const IDENTITY_REPLACEMENT_BEGUN_FIELDS = Object.freeze([
    'serverProfileId',
    'replacement',
    'device',
    'rooms',
    'previousUserIdentityRoot'
]);
export const IDENTITY_REPLACEMENT_COMPLETED_FIELDS = Object.freeze([
    'serverProfileId',
    'replacementId',
    'device',
    'revokedDeviceIds',
    'affectedRoomIds',
    'activeUserIdentityRoot'
]);
export const IDENTITY_REPLACEMENT_ABANDONED_FIELDS = Object.freeze([
    'serverProfileId',
    'replacementId',
    'deviceId',
    'status'
]);
export const ACCOUNT_REAUTH_TOKEN_FIELDS = Object.freeze([
    'serverProfileId',
    'purpose',
    'accountReauthToken',
    'expiresAt'
]);
export const LINK_REQUEST_RESPONSE_FIELDS = DEVICE_LINK_DECISION_FIELDS;
export const APPROVE_LINK_RESPONSE_FIELDS = DEVICE_LINK_DECISION_FIELDS;
export const REJECT_LINK_RESPONSE_FIELDS = DEVICE_LINK_DECISION_FIELDS;
export const LINK_DECIDED_FIELDS = Object.freeze([
    'serverProfileId',
    'linkRequest',
    'device'
]);
export const APPROVAL_PAYLOAD_FIELDS = Object.freeze([
    'serverProfileId',
    'requestId',
    'approverDeviceId',
    'approvedAt',
    'approvedCredential',
    'rootDelegationCertificate'
]);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

export function assertPlainObject(value, label) {
    if (!isPlainObject(value)) {
        throw new Error(`[DeviceIdentityManager] ${label} must be an object`);
    }
}

export function assertExactObject(value, fields, label) {
    assertPlainObject(value, label);
    const expected = [...fields].sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new Error(`[DeviceIdentityManager] ${label} shape is invalid`);
    }
}

export function requireString(value, fieldName) {
    if (typeof value !== 'string') {
        throw new Error(`[DeviceIdentityManager] ${fieldName} is required`);
    }
    const normalized = value;
    if (!normalized) {
        throw new Error(`[DeviceIdentityManager] ${fieldName} is required`);
    }
    return normalized;
}

export function validateBase64Url(value, fieldName) {
    const normalized = requireString(value, fieldName);
    if (normalized.includes('=') || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
        throw new Error(`[DeviceIdentityManager] ${fieldName} must be unpadded base64url`);
    }
    return normalized;
}

export function encodeBase64UrlBytes(bytes) {
    let binary = '';
    const chunkSize = 8192;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        binary += String.fromCharCode(...chunk);
    }
    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

export function encodeBase64UrlJson(value) {
    return encodeBase64UrlBytes(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeBase64UrlBytes(value, fieldName) {
    const normalized = validateBase64Url(value, fieldName);
    const padded = normalized
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

export function decodeBase64UrlJson(value, fieldName) {
    const bytes = decodeBase64UrlBytes(value, fieldName);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    assertPlainObject(parsed, fieldName);
    return parsed;
}

export function encodeCanonicalJsonBytes(value, fields, label) {
    assertExactObject(value, fields, label);
    return new TextEncoder().encode(JSON.stringify(value));
}

export function normalizeIsoTimestamp(value, fieldName) {
    const normalized = requireString(value, fieldName);
    const parsed = Date.parse(normalized);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== normalized) {
        throw new Error(`[DeviceIdentityManager] ${fieldName} must be a canonical ISO timestamp`);
    }
    return normalized;
}

export function normalizeServerProfileReadyDetail(detail) {
    assertExactObject(detail, SERVER_PROFILE_READY_FIELDS, 'server profile ready detail');
    const normalized = {
        accountAccessMode: requireString(detail.accountAccessMode, 'accountAccessMode'),
        protocol: requireString(detail.protocol, 'protocol'),
        serverProfileId: requireString(detail.serverProfileId, 'serverProfileId'),
        ciphersuite: requireString(detail.ciphersuite, 'ciphersuite'),
        mlsProtocolVersion: requireString(detail.mlsProtocolVersion, 'mlsProtocolVersion'),
        userId: requireString(detail.userId, 'userId')
    };
    if (!['normal', 'account_deletion_cleanup'].includes(normalized.accountAccessMode)) {
        throw new Error('[DeviceIdentityManager] account access mode is not supported');
    }
    if (normalized.protocol !== E2EE_PROTOCOL) {
        throw new Error('[DeviceIdentityManager] E2EE protocol is not supported');
    }
    if (normalized.ciphersuite !== E2EE_CIPHERSUITE) {
        throw new Error('[DeviceIdentityManager] E2EE ciphersuite is not supported');
    }
    if (normalized.mlsProtocolVersion !== E2EE_MLS_PROTOCOL_VERSION) {
        throw new Error('[DeviceIdentityManager] E2EE MLS protocol version is not supported');
    }

    return normalized;
}

export function normalizeServerProfileReadyEventDetail(detail) {
    assertExactObject(detail, SERVER_PROFILE_READY_EVENT_FIELDS, 'server profile ready event detail');
    const identity = normalizeServerProfileReadyDetail({
        accountAccessMode: detail.accountAccessMode,
        protocol: detail.protocol,
        serverProfileId: detail.serverProfileId,
        ciphersuite: detail.ciphersuite,
        mlsProtocolVersion: detail.mlsProtocolVersion,
        userId: detail.userId
    });
    const connectionGeneration = detail.connectionGeneration;
    if (!Number.isSafeInteger(connectionGeneration) || connectionGeneration <= 0) {
        throw new Error('[DeviceIdentityManager] connectionGeneration must be a positive safe integer');
    }
    return {
        ...identity,
        clientProfileId: requireString(detail.clientProfileId, 'clientProfileId'),
        connectionGeneration
    };
}

export function validateCreateDeviceOutput(device) {
    assertExactObject(device, CREATE_DEVICE_OUTPUT_FIELDS, 'createDevice output');
    requireString(device.deviceId, 'createDevice.deviceId');
    requireString(device.userId, 'createDevice.userId');
    assertExactObject(device.credential, DEVICE_CREDENTIAL_FIELDS, 'createDevice.credential');
    if (!Number.isSafeInteger(device.credential.userIdentityGeneration) || device.credential.userIdentityGeneration < 1) {
        throw new Error('[DeviceIdentityManager] createDevice.credential.userIdentityGeneration must be an integer');
    }
    validateBase64Url(device.devicePublicKey, 'createDevice.devicePublicKey');
    validateBase64Url(device.userRootPublicKey, 'createDevice.userRootPublicKey');
    normalizeSignedRootDelegationCertificate(device.rootDelegationCertificate, 'createDevice.rootDelegationCertificate');
    validateBase64Url(device.hpkePublicKey, 'createDevice.hpkePublicKey');
    if (device.ciphersuite !== E2EE_CIPHERSUITE) {
        throw new Error('[DeviceIdentityManager] createDevice ciphersuite is not supported');
    }
    if (device.protocolVersion !== E2EE_MLS_PROTOCOL_VERSION) {
        throw new Error('[DeviceIdentityManager] createDevice protocolVersion is not supported');
    }
}

export function normalizeSignedRootDelegationCertificate(value, label) {
    assertPlainObject(value, label);
    assertPlainObject(value.certificate, `${label}.certificate`);
    requireString(value.signature, `${label}.signature`);
    return value;
}

export function signedCertificateDepth(signedCertificate, label) {
    normalizeSignedRootDelegationCertificate(signedCertificate, label);
    const depth = Number(signedCertificate.certificate.depth);
    if (!Number.isSafeInteger(depth) || depth < 1) {
        throw new Error(`[DeviceIdentityManager] ${label}.certificate.depth must be a positive integer`);
    }
    return depth;
}

export function activeCertificateForDevice(certificates, deviceId) {
    if (!Array.isArray(certificates)) {
        throw new Error('[DeviceIdentityManager] root delegation certificate list must be an array');
    }
    const normalizedDeviceId = requireString(deviceId, 'deviceId');
    return certificates.find((certificate) => (
        certificate?.subjectDeviceId === normalizedDeviceId &&
        certificate?.revokedAt === null &&
        certificate?.signedCertificate
    )) || null;
}

export function normalizeDeviceState(data, serverProfileId) {
    assertExactObject(data, DEVICE_STATE_FIELDS, 'e2eeDeviceState data');
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeDeviceState serverProfileId does not match');
    }
    if (data.activeUserIdentityRoot !== null) {
        normalizeActiveUserIdentityRoot(data.activeUserIdentityRoot, serverProfileId);
    }
    if (!Array.isArray(data.trustedDevices)) {
        throw new Error('[DeviceIdentityManager] e2eeDeviceState trustedDevices must be an array');
    }
    if (!Array.isArray(data.pendingLinkRequests)) {
        throw new Error('[DeviceIdentityManager] e2eeDeviceState pendingLinkRequests must be an array');
    }
    if (data.pendingIdentityReplacement !== null) normalizeIdentityReplacementBegunData(data.pendingIdentityReplacement, serverProfileId);
    return data;
}

function normalizeActiveUserIdentityRoot(root, serverProfileId) {
    assertExactObject(root, ACTIVE_USER_IDENTITY_ROOT_FIELDS, 'activeUserIdentityRoot');
    if (root.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] activeUserIdentityRoot serverProfileId does not match');
    }
    requireString(root.userId, 'activeUserIdentityRoot.userId');
    validateBase64Url(root.rootPublicKey, 'activeUserIdentityRoot.rootPublicKey');
    if (!Number.isSafeInteger(root.generation) || root.generation < 1) {
        throw new Error('[DeviceIdentityManager] activeUserIdentityRoot.generation must be a positive integer');
    }
    requireString(root.activatedByDeviceId, 'activeUserIdentityRoot.activatedByDeviceId');
    normalizeIsoTimestamp(root.activatedAt, 'activeUserIdentityRoot.activatedAt');
    normalizeIsoTimestamp(root.createdAt, 'activeUserIdentityRoot.createdAt');
    return root;
}

export function normalizeSendReadinessInput(input) {
    assertExactObject(input, SEND_READINESS_INPUT_FIELDS, 'send readiness input');
    return Object.freeze({
        roomId: requireString(input.roomId, 'send readiness roomId')
    });
}

export function normalizeRegisterFirstDeviceData(data, serverProfileId, createdDevice) {
    assertExactObject(data, REGISTER_FIRST_DEVICE_FIELDS, 'e2eeFirstDeviceRegistered data');
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeFirstDeviceRegistered serverProfileId does not match');
    }
    if (!['registered', 'root-mismatch', 'device-not-registrable', 'roster-not-empty'].includes(data.outcome)) throw new Error('Invalid registration outcome');
    if (data.outcome !== 'registered') {
        if (data.device !== null) throw new Error('Registration refusal must not include authority');
        return data;
    }
    assertPlainObject(data.device, 'e2eeFirstDeviceRegistered device');
    if (data.device.deviceId !== createdDevice.deviceId) {
        throw new Error('[DeviceIdentityManager] e2eeFirstDeviceRegistered deviceId does not match the created device');
    }
    if (data.device.identityPublicKey !== createdDevice.devicePublicKey) {
        throw new Error('[DeviceIdentityManager] e2eeFirstDeviceRegistered identityPublicKey does not match the created device');
    }
    if (data.device.trustState !== 'trusted') {
        throw new Error('[DeviceIdentityManager] e2eeFirstDeviceRegistered device is not trusted');
    }
    if (data.device.userIdentityGeneration !== createdDevice.credential.userIdentityGeneration) {
        throw new Error('[DeviceIdentityManager] e2eeFirstDeviceRegistered device userIdentityGeneration must be 1');
    }
    if (data.device.identityEligibility !== 'eligible') {
        throw new Error('[DeviceIdentityManager] e2eeFirstDeviceRegistered device is not identity-eligible');
    }
    return data;
}

export function normalizeIdentityReplacementBegunData(data, serverProfileId) {
    assertExactObject(data, IDENTITY_REPLACEMENT_BEGUN_FIELDS, 'e2eeIdentityReplacementBegun data');
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementBegun serverProfileId does not match');
    }
    assertPlainObject(data.replacement, 'e2eeIdentityReplacementBegun replacement');
    requireString(data.replacement.replacementId, 'replacement.replacementId');
    assertPlainObject(data.device, 'e2eeIdentityReplacementBegun device');
    if (!Array.isArray(data.rooms)) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementBegun rooms must be an array');
    }
    return data;
}

export function normalizeIdentityReplacementCompletedData(data, serverProfileId) {
    assertExactObject(data, IDENTITY_REPLACEMENT_COMPLETED_FIELDS, 'e2eeIdentityReplacementCompleted data');
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementCompleted serverProfileId does not match');
    }
    requireString(data.replacementId, 'e2eeIdentityReplacementCompleted.replacementId');
    assertPlainObject(data.device, 'e2eeIdentityReplacementCompleted device');
    if (!Array.isArray(data.revokedDeviceIds)) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementCompleted revokedDeviceIds must be an array');
    }
    if (!Array.isArray(data.affectedRoomIds)) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementCompleted affectedRoomIds must be an array');
    }
    return data;
}

export function normalizeIdentityReplacementAbandonedData(data, serverProfileId, replacementId, deviceId) {
    assertExactObject(data, IDENTITY_REPLACEMENT_ABANDONED_FIELDS, 'e2eeIdentityReplacementAbandoned data');
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementAbandoned serverProfileId does not match');
    }
    if (data.replacementId !== replacementId) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementAbandoned replacementId does not match');
    }
    if (data.deviceId !== deviceId) {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementAbandoned deviceId does not match');
    }
    if (data.status !== 'abandoned') {
        throw new Error('[DeviceIdentityManager] e2eeIdentityReplacementAbandoned status must be abandoned');
    }
    return data;
}

export function normalizeAccountReauthTokenData(data, serverProfileId) {
    assertExactObject(data, ACCOUNT_REAUTH_TOKEN_FIELDS, 'e2eeAccountReauthTokenCreated data');
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeAccountReauthTokenCreated serverProfileId does not match');
    }
    if (data.purpose !== 'replace-e2ee-identity') {
        throw new Error('[DeviceIdentityManager] e2eeAccountReauthTokenCreated purpose is invalid');
    }
    validateBase64Url(data.accountReauthToken, 'accountReauthToken');
    normalizeIsoTimestamp(data.expiresAt, 'expiresAt');
    return data;
}

export function normalizeLinkRequestCreatedData(data, serverProfileId) {
    return normalizeApproveLinkData(data, serverProfileId);
}

export function normalizeApproveLinkData(data, serverProfileId) {
    assertDeviceLinkDecision(data);
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeDeviceLinkRequestApproved serverProfileId does not match');
    }
    return data;
}

export function normalizeRejectLinkData(data, serverProfileId) {
    assertDeviceLinkDecision(data);
    if (data.serverProfileId !== serverProfileId) {
        throw new Error('[DeviceIdentityManager] e2eeDeviceLinkRequestRejected serverProfileId does not match');
    }
    return data;
}

export function normalizeLinkDecidedData(data) {
    assertExactObject(data, LINK_DECIDED_FIELDS, 'e2eeDeviceLinkRequestDecided data');
    requireString(data.serverProfileId, 'e2eeDeviceLinkRequestDecided.serverProfileId');
    assertPlainObject(data.linkRequest, 'e2eeDeviceLinkRequestDecided.linkRequest');
    if (data.device !== null) {
        assertPlainObject(data.device, 'e2eeDeviceLinkRequestDecided.device');
    }
    return data;
}

export function normalizeSocketResponse(response, expectedEvent) {
    assertPlainObject(response, `${expectedEvent} response`);
    if (response.event !== expectedEvent) {
        throw new Error(`[DeviceIdentityManager] expected ${expectedEvent} response`);
    }
    assertPlainObject(response.data, `${expectedEvent} response data`);
    return response.data;
}

const IDENTITY_SETUP_REFUSALS = Object.freeze({
    e2eeBeginIdentityReplacement: Object.freeze(['E2EE_IDENTITY_CEREMONY_PENDING', 'E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'E2EE_REPLACEMENT_UNTRUST_SET_CHANGED']),
    e2eeCompleteIdentityReplacement: Object.freeze(['E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'E2EE_REPLACEMENT_UNTRUST_SET_CHANGED', 'E2EE_IDENTITY_REPLACEMENT_ROOT_MISMATCH']),
    e2eeAbandonIdentityReplacement: Object.freeze(['E2EE_IDENTITY_REPLACEMENT_NOT_FOUND']),
    e2eeRegisterRecoveredDevice: Object.freeze(['E2EE_IDENTITY_CEREMONY_PENDING', 'E2EE_IDENTITY_REPLACEMENT_NOT_FOUND', 'E2EE_REPLACEMENT_UNTRUST_SET_CHANGED'])
});

export function identitySetupRefusal(event, error) {
    return IDENTITY_SETUP_REFUSALS[event]?.includes(error?.code)
        ? Object.freeze({ status: 'refused', code: error.code, message: error.message }) : null;
}

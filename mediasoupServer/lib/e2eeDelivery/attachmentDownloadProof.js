import { assertDeclaredIdFields, parseUuidId, parseServerProfileId } from '../../../shared/idFamilyContract.mjs';
// the encrypted attachment download proof contract and its
// verification. Deliberately free of DB imports so enforcement is provable
// without infrastructure; callers supply the ticket/device truth.
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const mlsWasm = require('../e2ee/wasm/speakeasy_e2ee_mls.js');

export const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_VERSION = 'speakeasy-encrypted-attachment-download-proof-v1';
export const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_FIELDS = Object.freeze([
  'version',
  'serverProfileId',
  'roomId',
  'attachmentId',
  'ticket',
  'requesterDeviceId',
  'signedAt'
]);
export const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_HEADER_FIELDS = Object.freeze([
  'canonicalPayload',
  'deviceSignature'
]);
export const E2EE_DOWNLOAD_PROOF_INVALID_CODE = 'E2EE_DOWNLOAD_PROOF_INVALID';
export const ENCRYPTED_ATTACHMENT_DOWNLOAD_TICKET_TTL_MS = 60 * 1000;
// Tolerance for client clock drift against the server-issued ticket window.
export const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_CLOCK_SKEW_MS = 5 * 60 * 1000;
const ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_EXPECTED_FIELDS = Object.freeze([
  'serverProfileId',
  'roomId',
  'attachmentId',
  'ticket',
  'requesterDeviceId'
]);

function invalidDownloadProof(message) {
  const error = new Error(message);
  error.code = E2EE_DOWNLOAD_PROOF_INVALID_CODE;
  return error;
}

function requireProofString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) {
    throw invalidDownloadProof(`download proof ${fieldName} is invalid`);
  }
  return value;
}

function assertExactProofKeys(value, fields, fieldName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidDownloadProof(`download proof ${fieldName} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw invalidDownloadProof(`download proof ${fieldName} shape is invalid`);
  }
  return value;
}

export function decodeEncryptedAttachmentDownloadProofPayload(canonicalPayload) {
  const encoded = requireProofString(canonicalPayload, 'canonicalPayload');
  const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
  let parsed = null;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw invalidDownloadProof('download proof canonicalPayload is not JSON');
  }
  assertExactProofKeys(parsed, ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_FIELDS, 'canonicalPayload');
  try {
  assertDeclaredIdFields(parsed, { serverProfileId: parseServerProfileId, roomId: parseUuidId, attachmentId: parseUuidId, ticket: parseUuidId, requesterDeviceId: parseUuidId }, 'attachment download proof');
  } catch (error) {
    throw invalidDownloadProof(error.message);
  }
  for (const field of ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_FIELDS) {
    requireProofString(parsed[field], `canonicalPayload.${field}`);
  }
  const canonical = Buffer.from(
    JSON.stringify(Object.fromEntries(
      ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_FIELDS.map((field) => [field, parsed[field]])
    )),
    'utf8'
  ).toString('base64url');
  if (canonical !== encoded) {
    throw invalidDownloadProof('download proof canonicalPayload is not canonical');
  }
  return parsed;
}

export function assertEncryptedAttachmentDownloadProof({
  proof,
  expected,
  devicePublicKey,
  ticketExpiresAt
}) {
  assertExactProofKeys(proof, ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_HEADER_FIELDS, 'header');
  assertExactProofKeys(expected, ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_EXPECTED_FIELDS, 'expectations');
  const payload = decodeEncryptedAttachmentDownloadProofPayload(proof.canonicalPayload);
  const deviceSignature = requireProofString(proof.deviceSignature, 'deviceSignature');
  if (payload.version !== ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_VERSION) {
    throw invalidDownloadProof('download proof version is not supported');
  }
  for (const field of ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_EXPECTED_FIELDS) {
    if (payload[field] !== requireProofString(expected[field], `expectations.${field}`)) {
      throw invalidDownloadProof(`download proof ${field} does not match the request`);
    }
  }
  const expiresAt = new Date(ticketExpiresAt).getTime();
  if (!Number.isFinite(expiresAt)) {
    throw invalidDownloadProof('download proof ticket expiry is unreadable');
  }
  const signedAt = new Date(payload.signedAt).getTime();
  const windowStart = expiresAt - ENCRYPTED_ATTACHMENT_DOWNLOAD_TICKET_TTL_MS - ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_CLOCK_SKEW_MS;
  const windowEnd = expiresAt + ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_CLOCK_SKEW_MS;
  if (!Number.isFinite(signedAt) || signedAt < windowStart || signedAt > windowEnd) {
    throw invalidDownloadProof('download proof signedAt is outside the ticket window');
  }
  let verified = false;
  try {
    verified = mlsWasm.verifyDeviceSignature({
      devicePublicKey: requireProofString(devicePublicKey, 'devicePublicKey'),
      payload: proof.canonicalPayload,
      signature: deviceSignature
    })?.verified === true;
  } catch {
    throw invalidDownloadProof('download proof device signature is invalid');
  }
  if (!verified) {
    throw invalidDownloadProof('download proof device signature is invalid');
  }
  return payload;
}

import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const mlsWasm = require('./e2ee/wasm/speakeasy_e2ee_mls.js');

export const ROOM_MLS_OBSERVER_SNAPSHOT_FORMAT = 'mls-rs=0.55.4;mls-rs-core=0.27.0;mls-rs-codec=0.7.1;mls-rs-codec-derive=0.2.0;default-features=false;features=by_ref_proposal,export_key_generation,external_client,out_of_order,prior_epoch,private_message,secret_tree_access,serde';

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const OBSERVE_ROOM_GROUP_FIELDS = Object.freeze(['groupInfo', 'ratchetTree', 'groupContext', 'identityAuthority']);
const OBSERVE_ROOM_GROUP_OUTPUT_FIELDS = Object.freeze([
  'mlsGroupId',
  'roomId',
  'epoch',
  'groupContext',
  'externalPub',
  'observerSnapshot',
  'signerLeafIndex',
  'members'
]);
const VALIDATE_ROOM_COMMIT_FIELDS = Object.freeze([
  'observerSnapshot',
  'groupContext',
  'identityAuthority',
  'mlsMessage',
  'cachedProposals'
]);
const VALIDATE_ROOM_PROPOSAL_FIELDS = Object.freeze([
  'observerSnapshot',
  'groupContext',
  'identityAuthority',
  'mlsMessage'
]);
const VALIDATE_ROOM_COMMIT_OUTPUT_FIELDS = Object.freeze([
  'acceptedEpoch',
  'observerSnapshot',
  'proposalRefsApplied',
  'appliedProposalTypes',
  'members',
  'authenticatedData',
  'isExternal',
  'appliedProposalCount',
  'committerLeafIndex'
]);
const VALIDATE_ROOM_PROPOSAL_OUTPUT_FIELDS = Object.freeze([
  'proposalRef',
  'proposalMessageBytesHash',
  'proposalType',
  'senderLeafIndex',
  'senderDeviceId',
  'senderUserId',
  'removedLeafIndex',
  'removedDeviceId',
  'removedUserId',
  'proposalEpoch',
  'authenticatedData',
  'cachedProposal',
  'observerSnapshot'
]);
const OBSERVED_MEMBER_FIELDS = Object.freeze(['deviceId', 'userId', 'leafIndex']);

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function assertExactObject(value, fields, label) {
  assertPlainObject(value, label);
  const expected = [...fields].sort();
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} shape is invalid`);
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

function requireSafeInteger(value, fieldName) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${fieldName} must be a safe integer`);
  }
  return value;
}

function requireBase64Url(value, fieldName) {
  const normalized = requireString(value, fieldName);
  if (normalized.includes('=') || !BASE64URL_PATTERN.test(normalized)) {
    throw new Error(`${fieldName} must be unpadded base64url`);
  }
  const buffer = Buffer.from(normalized, 'base64url');
  if (buffer.length === 0 || buffer.toString('base64url') !== normalized) {
    throw new Error(`${fieldName} must be canonical base64url`);
  }
  return normalized;
}

function requireNullableBase64Url(value, fieldName) {
  if (value === null) {
    return null;
  }
  return requireBase64Url(value, fieldName);
}

function requireBase64UrlArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
  return value.map((entry, index) => requireBase64Url(entry, `${fieldName}[${index}]`));
}

function requireStringArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
  return value.map((entry, index) => requireString(entry, `${fieldName}[${index}]`));
}

function normalizeObservedMembers(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
  return value.map((member, index) => {
    assertExactObject(member, OBSERVED_MEMBER_FIELDS, `${fieldName}[${index}]`);
    return {
      deviceId: requireString(member.deviceId, `${fieldName}[${index}].deviceId`),
      userId: requireString(member.userId, `${fieldName}[${index}].userId`),
      leafIndex: requireSafeInteger(member.leafIndex, `${fieldName}[${index}].leafIndex`)
    };
  });
}

function normalizeWasmError(methodName, error) {
  let code = 'observer_failed';
  let message = 'MLS observer validation failed';
  if (error && typeof error === 'object') {
    if (typeof error.code === 'string' && error.code.trim()) {
      code = error.code.trim();
    }
    if (typeof error.message === 'string' && error.message.trim()) {
      message = error.message.trim();
    }
  }
  const wrapped = new Error(`MLS observer ${methodName} failed: ${message}`);
  wrapped.code = `E2EE_MLS_${code.toUpperCase()}`;
  return wrapped;
}

function invokeWasm(methodName, payload) {
  if (typeof mlsWasm[methodName] !== 'function') {
    throw new Error(`MLS observer WASM method is missing: ${methodName}`);
  }
  try {
    return mlsWasm[methodName](payload);
  } catch (error) {
    throw normalizeWasmError(methodName, error);
  }
}

export function observeRoomConversationMlsGroup(payload) {
  assertExactObject(payload, OBSERVE_ROOM_GROUP_FIELDS, 'observeRoomConversationMlsGroup payload');
  const normalized = {
    groupInfo: requireBase64Url(payload.groupInfo, 'observeRoomConversationMlsGroup.groupInfo'),
    ratchetTree: requireNullableBase64Url(payload.ratchetTree, 'observeRoomConversationMlsGroup.ratchetTree'),
    groupContext: payload.groupContext,
    identityAuthority: payload.identityAuthority
  };
  assertPlainObject(normalized.groupContext, 'observeRoomConversationMlsGroup.groupContext');
  assertPlainObject(normalized.identityAuthority, 'observeRoomConversationMlsGroup.identityAuthority');

  const output = invokeWasm('observeRoomConversationMlsGroup', normalized);
  assertExactObject(output, OBSERVE_ROOM_GROUP_OUTPUT_FIELDS, 'observeRoomConversationMlsGroup output');
  return {
    mlsGroupId: requireBase64Url(output.mlsGroupId, 'observeRoomConversationMlsGroup.output.mlsGroupId'),
    roomId: requireString(output.roomId, 'observeRoomConversationMlsGroup.output.roomId'),
    epoch: requireSafeInteger(output.epoch, 'observeRoomConversationMlsGroup.output.epoch'),
    groupContext: output.groupContext,
    externalPub: requireNullableBase64Url(output.externalPub, 'observeRoomConversationMlsGroup.output.externalPub'),
    observerSnapshot: requireBase64Url(
      output.observerSnapshot,
      'observeRoomConversationMlsGroup.output.observerSnapshot'
    ),
    signerLeafIndex: requireSafeInteger(
      output.signerLeafIndex,
      'observeRoomConversationMlsGroup.output.signerLeafIndex'
    ),
    members: normalizeObservedMembers(output.members, 'observeRoomConversationMlsGroup.output.members')
  };
}

export function validateRoomConversationMlsCommit(payload) {
  assertExactObject(payload, VALIDATE_ROOM_COMMIT_FIELDS, 'validateRoomConversationMlsCommit payload');
  const normalized = {
    observerSnapshot: requireBase64Url(
      payload.observerSnapshot,
      'validateRoomConversationMlsCommit.observerSnapshot'
    ),
    groupContext: payload.groupContext,
    identityAuthority: payload.identityAuthority,
    mlsMessage: requireBase64Url(payload.mlsMessage, 'validateRoomConversationMlsCommit.mlsMessage'),
    cachedProposals: requireBase64UrlArray(
      payload.cachedProposals,
      'validateRoomConversationMlsCommit.cachedProposals'
    )
  };
  assertPlainObject(normalized.groupContext, 'validateRoomConversationMlsCommit.groupContext');
  assertPlainObject(normalized.identityAuthority, 'validateRoomConversationMlsCommit.identityAuthority');

  const output = invokeWasm('validateRoomConversationMlsCommit', normalized);
  assertExactObject(output, VALIDATE_ROOM_COMMIT_OUTPUT_FIELDS, 'validateRoomConversationMlsCommit output');
  return {
    acceptedEpoch: requireSafeInteger(output.acceptedEpoch, 'validateRoomConversationMlsCommit.output.acceptedEpoch'),
    observerSnapshot: requireBase64Url(
      output.observerSnapshot,
      'validateRoomConversationMlsCommit.output.observerSnapshot'
    ),
    proposalRefsApplied: requireBase64UrlArray(
      output.proposalRefsApplied,
      'validateRoomConversationMlsCommit.output.proposalRefsApplied'
    ),
    appliedProposalTypes: requireStringArray(
      output.appliedProposalTypes,
      'validateRoomConversationMlsCommit.output.appliedProposalTypes'
    ),
    members: normalizeObservedMembers(output.members, 'validateRoomConversationMlsCommit.output.members'),
    authenticatedData: requireBase64Url(
      output.authenticatedData,
      'validateRoomConversationMlsCommit.output.authenticatedData'
    ),
    isExternal: output.isExternal === true,
    appliedProposalCount: requireSafeInteger(
      output.appliedProposalCount,
      'validateRoomConversationMlsCommit.output.appliedProposalCount'
    ),
    committerLeafIndex: requireSafeInteger(
      output.committerLeafIndex,
      'validateRoomConversationMlsCommit.output.committerLeafIndex'
    )
  };
}

export function validateRoomConversationMlsProposal(payload) {
  assertExactObject(payload, VALIDATE_ROOM_PROPOSAL_FIELDS, 'validateRoomConversationMlsProposal payload');
  const normalized = {
    observerSnapshot: requireBase64Url(
      payload.observerSnapshot,
      'validateRoomConversationMlsProposal.observerSnapshot'
    ),
    groupContext: payload.groupContext,
    identityAuthority: payload.identityAuthority,
    mlsMessage: requireBase64Url(payload.mlsMessage, 'validateRoomConversationMlsProposal.mlsMessage')
  };
  assertPlainObject(normalized.groupContext, 'validateRoomConversationMlsProposal.groupContext');
  assertPlainObject(normalized.identityAuthority, 'validateRoomConversationMlsProposal.identityAuthority');

  const output = invokeWasm('validateRoomConversationMlsProposal', normalized);
  assertExactObject(output, VALIDATE_ROOM_PROPOSAL_OUTPUT_FIELDS, 'validateRoomConversationMlsProposal output');
  return {
    proposalRef: requireBase64Url(
      output.proposalRef,
      'validateRoomConversationMlsProposal.output.proposalRef'
    ),
    proposalMessageBytesHash: requireBase64Url(
      output.proposalMessageBytesHash,
      'validateRoomConversationMlsProposal.output.proposalMessageBytesHash'
    ),
    proposalType: requireString(
      output.proposalType,
      'validateRoomConversationMlsProposal.output.proposalType'
    ),
    senderLeafIndex: requireSafeInteger(
      output.senderLeafIndex,
      'validateRoomConversationMlsProposal.output.senderLeafIndex'
    ),
    senderDeviceId: requireString(
      output.senderDeviceId,
      'validateRoomConversationMlsProposal.output.senderDeviceId'
    ),
    senderUserId: requireString(
      output.senderUserId,
      'validateRoomConversationMlsProposal.output.senderUserId'
    ),
    removedLeafIndex: requireSafeInteger(
      output.removedLeafIndex,
      'validateRoomConversationMlsProposal.output.removedLeafIndex'
    ),
    removedDeviceId: requireString(
      output.removedDeviceId,
      'validateRoomConversationMlsProposal.output.removedDeviceId'
    ),
    removedUserId: requireString(
      output.removedUserId,
      'validateRoomConversationMlsProposal.output.removedUserId'
    ),
    proposalEpoch: requireSafeInteger(
      output.proposalEpoch,
      'validateRoomConversationMlsProposal.output.proposalEpoch'
    ),
    authenticatedData: requireBase64Url(
      output.authenticatedData,
      'validateRoomConversationMlsProposal.output.authenticatedData'
    ),
    cachedProposal: requireBase64Url(
      output.cachedProposal,
      'validateRoomConversationMlsProposal.output.cachedProposal'
    ),
    observerSnapshot: requireBase64Url(
      output.observerSnapshot,
      'validateRoomConversationMlsProposal.output.observerSnapshot'
    )
  };
}

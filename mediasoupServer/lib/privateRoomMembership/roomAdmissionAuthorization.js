import crypto from 'crypto';
import { createRequire } from 'module';
import {
  assertPrivateRoomAdmissionBatchSize,
  normalizePrivateRoomAdmissionTargetUserIds
} from '../../../shared/roomDtoContract.mjs';
import { isPostgres } from '../kyselyDb.js';
import { getServerProfileIdInTransaction } from '../e2eeServerProfileDb.js';
import { isoTimestamp, normalizeDate, toDbTimestamp } from '../serverDateTime.js';
import {
  allocateMembershipGeneration,
  base64UrlToBuffer,
  bufferToBase64Url,
  canonicalJson,
  createMembershipError,
  createRoomAdmissionUnavailableError,
  ensureMutationLockRow,
  getRoomMlsGroup,
  insertStrictAudit,
  jsonArrayValue,
  normalizeNonEmptyString,
  normalizePositiveInteger,
  normalizeTrustState,
  nowValue,
  parseJsonArray,
  parseJsonObject,
  requireMembershipMutationContext,
  sha256Base64Url,
  withPrivateRoomMembershipMutation,
  writeRecord
} from './mutationKernel.js';
import { assertAuthorityWriteTransaction } from '../e2eeDelivery/transactionInfra.js';
import { cancelHeldRoomTurnsInTransaction, advanceRoomAuthorityRevisionInTransaction } from '../e2eeRoomAuthorityTransitions.js';

const require = createRequire(import.meta.url);
const mlsWasm = require('../e2ee/wasm/speakeasy_e2ee_mls.js');

const ACTIVE = 'active';
const PENDING = 'pending';
const REVOKED = 'revoked';
const DECLINED = 'declined';
const CANCELED = 'canceled';
const ROOM_ADMISSION_PROTOCOL = 'speakeasy-e2ee-v1';
const ROOM_ADMISSION_KIND = 'private_room_admission_v1';
const PRIVATE_ROOM_CLIENT_INSTANT_SKEW_MS = 5 * 60 * 1000;
const DIRECT_PRIVATE_ROOM_KIND = 'direct';
const OWNER_ROLE_TRANSITION_GENESIS_HASH = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function requireFreshClientInstant(valueIso, now, { field, code }) {
  const valueMs = normalizeDate(valueIso, field).getTime();
  const nowMs = normalizeDate(now, 'now').getTime();
  if (Math.abs(valueMs - nowMs) > PRIVATE_ROOM_CLIENT_INSTANT_SKEW_MS) {
    throw createMembershipError(
      code,
      'client-supplied instant must be within the server clock-skew window',
      { field, value: valueIso }
    );
  }
  return valueMs;
}

async function assertRoomAdmitsAdditionalMembers(trx, { roomId }) {
  const room = await trx
    .selectFrom('rooms')
    .select(['private_room_kind'])
    .where('id', '=', roomId)
    .executeTakeFirst();
  if (!room) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_ROOM_NOT_FOUND',
      'room admission authorization requires an existing room',
      { roomId }
    );
  }
  if (String(room.private_room_kind) === DIRECT_PRIVATE_ROOM_KIND) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_DIRECT_ROOM_IMMUTABLE',
      'direct conversations cannot admit additional members',
      { roomId }
    );
  }
}

export function canonicalizeRoomAdmissionAuthorization(authorization) {
  return mlsWasm.canonicalizeRoomAdmissionAuthorization({ authorization });
}

function normalizeSignerCertificateChain(value, fieldName = 'signerCertificateChain') {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_SIGNER_CHAIN_REQUIRED',
      `${fieldName} must contain one or two certificates`
    );
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw createMembershipError('PRIVATE_ROOM_ADMISSION_SIGNER_CHAIN_INVALID', `${fieldName}[${index}] must be an object`);
    }
    if (!entry.certificate || typeof entry.certificate !== 'object' || Array.isArray(entry.certificate)) {
      throw createMembershipError(
        'PRIVATE_ROOM_ADMISSION_SIGNER_CHAIN_INVALID',
        `${fieldName}[${index}].certificate must be an object`
      );
    }
    return {
      certificate: entry.certificate,
      signature: normalizeNonEmptyString(entry.signature, `${fieldName}[${index}].signature`)
    };
  });
}

async function identityRootForVerification(trx, { userId, activeOnly = true }) {
  const serverProfileId = await getServerProfileIdInTransaction(trx);
  let query = trx
    .selectFrom('e2ee_user_identity_roots')
    .selectAll()
    .where('user_id', '=', userId)
    .where('server_profile_id', '=', serverProfileId);
  if (activeOnly) {
    query = query.where('is_active', '=', true);
  }
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const roots = activeOnly ? [await query.executeTakeFirst()].filter(Boolean) : await query.orderBy('generation', 'desc').execute();
  if (roots.length === 0) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_ROOT_NOT_FOUND', 'authorizing user identity root was not found', { userId });
  }
  return roots;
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

function requireWasmResult(result, code, message) {
  if (result?.verified !== true) {
    throw createMembershipError(code, message);
  }
  return result;
}

export async function verifyOwnerRoleTransitionSignatureInTransaction(trx, {
  transition,
  canonicalBytes,
  signature,
  signerCertificateChain
}) {
  if (!trx) {
    throw new TypeError('verifyOwnerRoleTransitionSignatureInTransaction requires trx');
  }
  if (!transition || typeof transition !== 'object' || Array.isArray(transition)) {
    throw new TypeError('transition must be an object');
  }
  const normalizedCanonicalBytes = normalizeNonEmptyString(canonicalBytes, 'canonicalBytes');
  const normalizedSignature = normalizeNonEmptyString(signature, 'signature');
  const normalizedChain = normalizeSignerCertificateChain(signerCertificateChain);
  const decodedBytes = base64UrlToBuffer(normalizedCanonicalBytes, 'canonicalBytes');
  let decodedTransition;
  try {
    decodedTransition = JSON.parse(decodedBytes.toString('utf8'));
  } catch {
    throw createMembershipError('PRIVATE_ROOM_OWNER_TRANSITION_CANONICAL_INVALID', 'owner transition canonical bytes must be JSON');
  }
  if (canonicalJson(decodedTransition) !== canonicalJson(transition)) {
    throw createMembershipError(
      'PRIVATE_ROOM_OWNER_TRANSITION_CANONICAL_MISMATCH',
      'owner transition canonical bytes do not match transition'
    );
  }

  const priorOwnerUserId = normalizeNonEmptyString(transition.priorOwnerUserId, 'transition.priorOwnerUserId');
  const priorOwnerDeviceId = normalizeNonEmptyString(transition.priorOwnerDeviceId, 'transition.priorOwnerDeviceId');
  const issuedAt = isoTimestamp(transition.issuedAt, 'transition.issuedAt');
  requireFreshClientInstant(issuedAt, new Date(), {
    field: 'transition.issuedAt',
    code: 'PRIVATE_ROOM_OWNER_TRANSITION_ISSUED_AT_NOT_FRESH'
  });
  const device = await trx
    .selectFrom('e2ee_devices')
    .select(['device_id', 'user_id', 'identity_public_key', 'trust_state'])
    .where('device_id', '=', priorOwnerDeviceId)
    .where('user_id', '=', priorOwnerUserId)
    .executeTakeFirst();
  if (!device || String(device.trust_state) !== 'trusted') {
    throw createMembershipError(
      'PRIVATE_ROOM_OWNER_TRANSITION_SIGNER_NOT_TRUSTED',
      'owner transition signer must be the trusted prior-owner device'
    );
  }
  const devicePublicKey = bufferToBase64Url(device.identity_public_key, 'device.identity_public_key');
  const [activeRoot] = await identityRootForVerification(trx, { userId: priorOwnerUserId });
  requireWasmResult(
    mlsWasm.verifyRootDelegationChain({
      payloadSignerDevicePublicKey: devicePublicKey,
      certificateChain: normalizedChain,
      expectedRootPublicKey: String(activeRoot.root_public_key),
      requiredCapability: 'membership-authorization',
      subjectIssuedAt: null,
      now: issuedAt,
      revokedCertificates: await revokedCertificates(trx, {
        userId: priorOwnerUserId,
        rootGeneration: Number(activeRoot.generation)
      }),
      revokedDeviceIds: await revokedDeviceIds(trx, { userId: priorOwnerUserId })
    }),
    'PRIVATE_ROOM_OWNER_TRANSITION_SIGNER_CHAIN_INVALID',
    'owner transition signer certificate chain did not verify'
  );
  requireWasmResult(
    mlsWasm.verifyDeviceSignature({
      devicePublicKey,
      payload: normalizedCanonicalBytes,
      signature: normalizedSignature
    }),
    'PRIVATE_ROOM_OWNER_TRANSITION_SIGNATURE_INVALID',
    'owner transition detached signature did not verify'
  );
  return {
    canonicalBytes: normalizedCanonicalBytes,
    transitionHash: sha256Base64Url(decodedBytes),
    signature: normalizedSignature,
    signerCertificateChain: normalizedChain
  };
}

function mapOwnerAuthorityChainRow(row) {
  const canonicalBytes = bufferToBase64Url(row.canonical_authenticated_data, 'canonical_authenticated_data');
  const decodedBytes = base64UrlToBuffer(canonicalBytes, 'canonicalBytes');
  let transition;
  try {
    transition = JSON.parse(decodedBytes.toString('utf8'));
  } catch {
    throw createMembershipError(
      'PRIVATE_ROOM_OWNER_AUTHORITY_CHAIN_CANONICAL_INVALID',
      'stored owner transition canonical bytes must be JSON'
    );
  }
  const transitionHash = String(row.transition_hash);
  if (sha256Base64Url(decodedBytes) !== transitionHash) {
    throw createMembershipError(
      'PRIVATE_ROOM_OWNER_AUTHORITY_CHAIN_HASH_MISMATCH',
      'stored owner transition hash does not match canonical bytes'
    );
  }
  return {
    transition,
    canonicalBytes,
    transitionHash,
    signature: normalizeNonEmptyString(row.detached_signature, 'detached_signature'),
    signerCertificateChain: normalizeSignerCertificateChain(
      parseJsonArray(row.signer_certificate_chain_json, 'signer_certificate_chain_json'),
      'signer_certificate_chain_json'
    )
  };
}

export async function loadOwnerAuthorityChain(queryDb, { roomId, mlsGroupId }) {
  const rows = await queryDb
    .selectFrom('private_room_owner_role_transitions')
    .select([
      'transition_hash',
      'mls_group_id',
      'next_owner_role_epoch',
      'canonical_authenticated_data',
      'detached_signature',
      'signer_certificate_chain_json'
    ])
    .where('room_id', '=', roomId)
    .orderBy('next_owner_role_epoch', 'asc')
    .execute();
  const chain = rows.map((row) => {
    if (bufferToBase64Url(row.mls_group_id, 'mls_group_id') !== mlsGroupId) {
      throw createMembershipError(
        'PRIVATE_ROOM_OWNER_AUTHORITY_CHAIN_GROUP_MISMATCH',
        'owner authority chain contains a transition for another MLS group'
      );
    }
    return mapOwnerAuthorityChainRow(row);
  });
  for (let index = 0; index < chain.length; index += 1) {
    const expectedNextEpoch = index + 2;
    if (Number(chain[index].transition.nextOwnerRoleEpoch) !== expectedNextEpoch) {
      throw createMembershipError(
        'PRIVATE_ROOM_OWNER_AUTHORITY_CHAIN_EPOCH_GAP',
        'owner authority chain epochs must be contiguous from the creator epoch'
      );
    }
    if (index > 0 && chain[index].transition.priorTransitionHash !== chain[index - 1].transitionHash) {
      throw createMembershipError(
        'PRIVATE_ROOM_OWNER_AUTHORITY_CHAIN_LINK_MISMATCH',
        'owner authority chain priorTransitionHash does not match its predecessor'
      );
    }
  }
  return chain;
}

export function roomAdmissionOwnerAuthorityContext({ authorization, ownerAuthorityChain, fallbackRoot }) {
  const normalizedAuthorization = parseJsonObject(authorization, 'authorization');
  const ownerUserId = normalizeNonEmptyString(
    normalizedAuthorization.authorizingOwnerUserId,
    'authorization.authorizingOwnerUserId'
  );
  const ownerMembershipGeneration = normalizePositiveInteger(
    normalizedAuthorization.authorizingOwnerMembershipGeneration,
    'authorization.authorizingOwnerMembershipGeneration'
  );
  const ownerRoleEpoch = normalizePositiveInteger(
    normalizedAuthorization.authorizingOwnerRoleEpoch,
    'authorization.authorizingOwnerRoleEpoch'
  );
  let ownerAuthorityAnchor;
  if (ownerAuthorityChain.length === 0) {
    ownerAuthorityAnchor = {
      ownerUserId,
      ownerRootPublicKey: normalizeNonEmptyString(
        fallbackRoot.root_public_key,
        'root.root_public_key'
      ),
      ownerRootGeneration: normalizePositiveInteger(
        fallbackRoot.generation,
        'root.generation'
      ),
      ownerMembershipGeneration,
      ownerRoleEpoch,
      transitionHash: OWNER_ROLE_TRANSITION_GENESIS_HASH
    };
  } else {
    const firstEntry = ownerAuthorityChain[0];
    const firstTransition = parseJsonObject(
      firstEntry.transition,
      'ownerAuthorityChain[0].transition'
    );
    const firstSignerChain = normalizeSignerCertificateChain(
      firstEntry.signerCertificateChain,
      'ownerAuthorityChain[0].signerCertificateChain'
    );
    const rootCertificate = parseJsonObject(
      firstSignerChain[0].certificate,
      'ownerAuthorityChain[0].rootCertificate'
    );
    ownerAuthorityAnchor = {
      ownerUserId: normalizeNonEmptyString(
        firstTransition.priorOwnerUserId,
        'ownerAuthorityChain[0].transition.priorOwnerUserId'
      ),
      ownerRootPublicKey: normalizeNonEmptyString(
        rootCertificate.rootPublicKey,
        'ownerAuthorityChain[0].rootCertificate.rootPublicKey'
      ),
      ownerRootGeneration: normalizePositiveInteger(
        rootCertificate.rootGeneration,
        'ownerAuthorityChain[0].rootCertificate.rootGeneration'
      ),
      ownerMembershipGeneration: normalizePositiveInteger(
        firstTransition.priorOwnerMembershipGeneration,
        'ownerAuthorityChain[0].transition.priorOwnerMembershipGeneration'
      ),
      ownerRoleEpoch: normalizePositiveInteger(
        firstTransition.priorOwnerRoleEpoch,
        'ownerAuthorityChain[0].transition.priorOwnerRoleEpoch'
      ),
      transitionHash: normalizeNonEmptyString(
        firstTransition.priorTransitionHash,
        'ownerAuthorityChain[0].transition.priorTransitionHash'
      )
    };
  }
  return {
    ownerAuthorityAnchor,
    expectedOwnerAuthorityHead: {
      ownerUserId,
      ownerMembershipGeneration,
      ownerRoleEpoch,
      transitionHash: ownerAuthorityChain.length === 0
        ? OWNER_ROLE_TRANSITION_GENESIS_HASH
        : normalizeNonEmptyString(
          ownerAuthorityChain[ownerAuthorityChain.length - 1].transitionHash,
          'ownerAuthorityChain.final.transitionHash'
        )
    }
  };
}

async function verifyRoomAdmissionAuthorizationWithChain(trx, {
  authorization,
  signature,
  signerCertificateChain,
  ownerAuthorityChain,
  enforceCurrentRevocations = true
}) {
  const normalizedChain = normalizeSignerCertificateChain(signerCertificateChain);
  const ownerUserId = normalizeNonEmptyString(authorization?.authorizingOwnerUserId, 'authorization.authorizingOwnerUserId');
  const roots = await identityRootForVerification(trx, {
    userId: ownerUserId,
    activeOnly: enforceCurrentRevocations
  });
  const signerCertificateHash = mlsWasm.canonicalizeRootDelegationCertificate({
    certificate: normalizedChain[normalizedChain.length - 1].certificate
  }).canonicalHash;
  let lastError = null;
  for (const root of roots) {
    const rootRevokedCertificates = enforceCurrentRevocations
      ? await revokedCertificates(trx, { userId: ownerUserId, rootGeneration: Number(root.generation) })
      : [];
    if (rootRevokedCertificates.some((entry) => entry.certificateHash === signerCertificateHash)) {
      throw createMembershipError('PRIVATE_ROOM_ADMISSION_DEVICE_NOT_TRUSTED', 'room admission signer certificate is revoked');
    }
    try {
      const authorityContext = roomAdmissionOwnerAuthorityContext({
        authorization,
        ownerAuthorityChain,
        fallbackRoot: root
      });
      const verified = mlsWasm.verifyRoomAdmissionAuthorization({
        authorization,
        signature,
        signerCertificateChain: normalizedChain,
        ownerAuthorityChain,
        ...authorityContext,
        expectedRootPublicKey: String(root.root_public_key),
        revokedCertificates: rootRevokedCertificates,
        revokedDeviceIds: enforceCurrentRevocations ? await revokedDeviceIds(trx, { userId: ownerUserId }) : []
      });
      if (verified?.verified === true) {
        return verified;
      }
    } catch (error) {
      lastError = error;
    }
  }
  throw createMembershipError(
    'PRIVATE_ROOM_ADMISSION_SIGNATURE_INVALID',
    'room admission authorization signature did not verify',
    lastError ? { cause: lastError } : {}
  );
}

async function getActiveOwnerMembershipForUpdate(trx, { roomId, ownerUserId }) {
  let query = trx
    .selectFrom('private_room_members')
    .select(['user_id', 'role', 'membership_generation', 'membership_lifecycle_state', 'owner_role_epoch'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', ownerUserId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  const owner = await query.executeTakeFirst();
  if (!owner || String(owner.role) !== 'owner' || String(owner.membership_lifecycle_state) !== ACTIVE) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_OWNER_NOT_ACTIVE_OWNER',
      'room admission authorization requires an active owner membership',
      { roomId, ownerUserId }
    );
  }
  return {
    userId: String(owner.user_id),
    membershipGeneration: Number(owner.membership_generation),
    ownerRoleEpoch: Number(owner.owner_role_epoch)
  };
}

export async function getTrustedDeviceEpochForUpdate(trx, { deviceId, userId }) {
  assertAuthorityWriteTransaction(trx);
  const normalizedDeviceId = normalizeNonEmptyString(deviceId, 'deviceId');
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  let deviceQuery = trx
    .selectFrom('e2ee_devices')
    .select(['device_id', 'user_id', 'trust_state', 'identity_public_key'])
    .where('device_id', '=', normalizedDeviceId)
    .where('user_id', '=', normalizedUserId);
  if (isPostgres()) {
    deviceQuery = deviceQuery.forUpdate();
  }
  const device = await deviceQuery.executeTakeFirst();
  if (!device) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_DEVICE_NOT_FOUND', 'authorizing owner device was not found', {
      deviceId: normalizedDeviceId,
      userId: normalizedUserId
    });
  }
  const deviceTrustState = normalizeTrustState(device.trust_state, 'device.trust_state');
  await trx
    .insertInto('e2ee_device_trust_epochs')
    .values(writeRecord({
      device_id: normalizedDeviceId,
      trust_epoch: 1,
      trust_state: deviceTrustState,
      updated_at: nowValue()
    }))
    .onConflict((oc) => oc.column('device_id').doNothing())
    .execute();
  let epochQuery = trx
    .selectFrom('e2ee_device_trust_epochs')
    .select(['device_id', 'trust_epoch', 'trust_state'])
    .where('device_id', '=', normalizedDeviceId);
  if (isPostgres()) {
    epochQuery = epochQuery.forUpdate();
  }
  const epoch = await epochQuery.executeTakeFirst();
  if (!epoch) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_DEVICE_EPOCH_NOT_FOUND', 'authorizing device trust epoch was not found');
  }
  if (deviceTrustState !== 'trusted' || String(epoch.trust_state) !== 'trusted') {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_DEVICE_NOT_TRUSTED', 'authorizing owner device is not trusted', {
      deviceId: normalizedDeviceId
    });
  }
  return {
    deviceId: normalizedDeviceId,
    trustEpoch: Number(epoch.trust_epoch),
    devicePublicKey: bufferToBase64Url(device.identity_public_key, 'identity_public_key')
  };
}

async function assertTargetHasNoCurrentMembership(trx, { roomId, targetUserId }) {
  const row = await trx
    .selectFrom('private_room_members')
    .select(['membership_lifecycle_state'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', targetUserId)
    .executeTakeFirst();
  if (row) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_TARGET_ALREADY_MEMBER',
      'room admission target already has a private-room membership row',
      { roomId, targetUserId, lifecycleState: row.membership_lifecycle_state }
    );
  }
}

async function assertNoPendingAuthorizationForTarget(trx, { roomId, targetUserId, authorizationId = null }) {
  let query = trx
    .selectFrom('private_room_admission_authorizations')
    .select(['authorization_id'])
    .where('room_id', '=', roomId)
    .where('target_user_id', '=', targetUserId)
    .where('status', '=', PENDING);
  if (authorizationId !== null) {
    query = query.where('authorization_id', '!=', authorizationId);
  }
  const existing = await query.executeTakeFirst();
  if (existing) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_TARGET_ALREADY_PENDING',
      'room admission target already has a pending authorization',
      { roomId, targetUserId, authorizationId: String(existing.authorization_id) }
    );
  }
}

async function requireReservedGeneration(trx, { roomId, targetUserId, targetMembershipGeneration }) {
  const generation = normalizePositiveInteger(targetMembershipGeneration, 'targetMembershipGeneration');
  const counter = await trx
    .selectFrom('private_room_membership_generation_counters')
    .select(['last_generation'])
    .where('room_id', '=', roomId)
    .where('user_id', '=', targetUserId)
    .executeTakeFirst();
  if (!counter || Number(counter.last_generation) !== generation) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_GENERATION_NOT_RESERVED',
      'room admission authorization generation is not the latest burned reservation',
      { roomId, targetUserId, targetMembershipGeneration: generation }
    );
  }
  return generation;
}

async function buildCurrentAuthorizationSnapshot(trx, {
  roomId,
  targetUserId,
  ownerUserId,
  ownerDeviceId,
  reservedRoomMlsGroupId = null
}) {
  let mlsGroupId;
  let owner;
  if (reservedRoomMlsGroupId !== null) {
    mlsGroupId = normalizeNonEmptyString(reservedRoomMlsGroupId, 'reservedRoomMlsGroupId');
    if (base64UrlToBuffer(mlsGroupId, 'reservedRoomMlsGroupId').length !== 32) {
      throw createMembershipError(
        'PRIVATE_ROOM_ADMISSION_RESERVED_MLS_GROUP_INVALID',
        'reserved private-room MLS group id must be 32 bytes'
      );
    }
    const room = await trx
      .selectFrom('rooms')
      .select(['created_by', 'is_private', 'private_room_bootstrap_state'])
      .where('id', '=', roomId)
      .executeTakeFirst();
    if (
      !room
      || !(room.is_private === true || room.is_private === 1)
      || String(room.private_room_bootstrap_state) !== 'pending'
      || String(room.created_by) !== ownerUserId
    ) {
      throw createMembershipError(
        'PRIVATE_ROOM_ADMISSION_BOOTSTRAP_ROOM_INVALID',
        'reserved room authorization does not match the pending room creator'
      );
    }
    owner = { membershipGeneration: 1, ownerRoleEpoch: 1 };
  } else {
    const group = await getRoomMlsGroup(trx, roomId);
    mlsGroupId = bufferToBase64Url(group.mls_group_id, 'mls_group_id');
    owner = await getActiveOwnerMembershipForUpdate(trx, { roomId, ownerUserId });
  }
  const device = await getTrustedDeviceEpochForUpdate(trx, { deviceId: ownerDeviceId, userId: ownerUserId });
  await assertTargetHasNoCurrentMembership(trx, { roomId, targetUserId });
  return {
    mlsGroupId,
    ownerMembershipGeneration: owner.membershipGeneration,
    ownerRoleEpoch: owner.ownerRoleEpoch,
    deviceTrustEpoch: device.trustEpoch,
    devicePublicKey: device.devicePublicKey
  };
}

export function buildRoomAdmissionAuthorizationPayload({
  authorizationId,
  roomId,
  mlsGroupId,
  targetUserId,
  targetMembershipGeneration,
  ownerUserId,
  ownerDeviceId,
  ownerDevicePublicKey,
  deviceTrustEpoch,
  ownerMembershipGeneration,
  ownerRoleEpoch,
  authorizedAt
}) {
  return {
    protocol: ROOM_ADMISSION_PROTOCOL,
    authorizationKind: ROOM_ADMISSION_KIND,
    authorizationId,
    roomId,
    mlsGroupId,
    targetUserId,
    targetMembershipGeneration,
    authorizingOwnerUserId: ownerUserId,
    authorizingOwnerDeviceId: ownerDeviceId,
    authorizingDevicePublicKey: ownerDevicePublicKey,
    authorizingDeviceTrustEpoch: deviceTrustEpoch,
    authorizingOwnerMembershipGeneration: ownerMembershipGeneration,
    authorizingOwnerRoleEpoch: ownerRoleEpoch,
    authorizedAt
  };
}

export async function createRoomAdmissionAuthorizationChallenge(ctx, {
  authorizationId = crypto.randomUUID(),
  targetUserId,
  targetMembershipGeneration = null,
  ownerUserId = ctx?.actorUserId,
  ownerDeviceId = ctx?.actorDeviceId,
  authorizedAt = new Date(),
  reservedRoomMlsGroupId = null
}) {
  const trx = requireMembershipMutationContext(ctx, 'createRoomAdmissionAuthorizationChallenge');
  const normalizedAuthorizationId = normalizeNonEmptyString(authorizationId, 'authorizationId');
  const normalizedTargetUserId = normalizeNonEmptyString(targetUserId, 'targetUserId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  const normalizedOwnerDeviceId = normalizeNonEmptyString(ownerDeviceId, 'ownerDeviceId');
  const authorizedAtIso = isoTimestamp(toDbTimestamp(authorizedAt, 'authorizedAt'), 'authorizedAt');
  await assertNoPendingAuthorizationForTarget(trx, {
    roomId: ctx.roomId,
    targetUserId: normalizedTargetUserId,
    authorizationId: normalizedAuthorizationId
  });
  const snapshot = await buildCurrentAuthorizationSnapshot(trx, {
    roomId: ctx.roomId,
    targetUserId: normalizedTargetUserId,
    ownerUserId: normalizedOwnerUserId,
    ownerDeviceId: normalizedOwnerDeviceId,
    reservedRoomMlsGroupId
  });
  const generation = targetMembershipGeneration === null
    ? await allocateMembershipGeneration(trx, { roomId: ctx.roomId, userId: normalizedTargetUserId })
    : await requireReservedGeneration(trx, {
      roomId: ctx.roomId,
      targetUserId: normalizedTargetUserId,
      targetMembershipGeneration
    });
  const authorization = buildRoomAdmissionAuthorizationPayload({
    authorizationId: normalizedAuthorizationId,
    roomId: ctx.roomId,
    mlsGroupId: snapshot.mlsGroupId,
    targetUserId: normalizedTargetUserId,
    targetMembershipGeneration: generation,
    ownerUserId: normalizedOwnerUserId,
    ownerDeviceId: normalizedOwnerDeviceId,
    ownerDevicePublicKey: snapshot.devicePublicKey,
    deviceTrustEpoch: snapshot.deviceTrustEpoch,
    ownerMembershipGeneration: snapshot.ownerMembershipGeneration,
    ownerRoleEpoch: snapshot.ownerRoleEpoch,
    authorizedAt: authorizedAtIso
  });
  const canonical = canonicalizeRoomAdmissionAuthorization(authorization);
  return {
    authorizationId: normalizedAuthorizationId,
    targetUserId: normalizedTargetUserId,
    targetMembershipGeneration: generation,
    authorization,
    canonicalBytes: String(canonical.canonicalBytes),
    canonicalHash: String(canonical.canonicalHash),
  };
}

function authorizationPayloadFromRow(row) {
  return buildRoomAdmissionAuthorizationPayload({
    authorizationId: String(row.authorization_id),
    roomId: String(row.room_id),
    mlsGroupId: bufferToBase64Url(row.mls_group_id, 'mls_group_id'),
    targetUserId: String(row.target_user_id),
    targetMembershipGeneration: Number(row.target_membership_generation),
    ownerUserId: String(row.authorizing_owner_user_id),
    ownerDeviceId: String(row.authorizing_owner_device_id),
    ownerDevicePublicKey: bufferToBase64Url(row.authorizing_device_public_key, 'authorizing_device_public_key'),
    deviceTrustEpoch: Number(row.authorizing_device_trust_epoch),
    ownerMembershipGeneration: Number(row.authorizing_owner_membership_generation),
    ownerRoleEpoch: Number(row.authorizing_owner_role_epoch),
    authorizedAt: isoTimestamp(row.authorized_at, 'authorized_at')
  });
}

async function mapRoomAdmissionAuthorizationEvidenceRow(queryDb, row) {
  const authorization = authorizationPayloadFromRow(row);
  return {
    authorizationId: authorization.authorizationId,
    authorization,
    canonicalBytes: bufferToBase64Url(row.canonical_authorization, 'canonical_authorization'),
    canonicalHash: String(row.canonical_authorization_hash),
    signature: bufferToBase64Url(row.authorization_signature, 'authorization_signature'),
    signerCertificateChain: normalizeSignerCertificateChain(
      parseJsonArray(row.signer_certificate_chain_json, 'signer_certificate_chain_json'),
      'signer_certificate_chain_json'
    ),
    ownerAuthorityChain: await loadOwnerAuthorityChain(queryDb, {
      roomId: authorization.roomId,
      mlsGroupId: authorization.mlsGroupId
    })
  };
}

function assertStoredAuthorizationCanonical(row, authorization) {
  const canonical = canonicalizeRoomAdmissionAuthorization(authorization);
  const storedCanonicalBytes = bufferToBase64Url(row.canonical_authorization, 'canonical_authorization');
  if (
    String(canonical.canonicalBytes) !== storedCanonicalBytes
    || String(canonical.canonicalHash) !== String(row.canonical_authorization_hash)
  ) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_STORED_CANONICAL_MISMATCH',
      'stored room admission authorization is not canonical'
    );
  }
  return canonical;
}

export async function storeSignedRoomAdmissionAuthorization(ctx, {
  authorization,
  signature,
  signerCertificateChain,
  reservedRoomMlsGroupId = null
}) {
  const trx = requireMembershipMutationContext(ctx, 'storeSignedRoomAdmissionAuthorization');
  const normalizedChain = normalizeSignerCertificateChain(signerCertificateChain);
  const authorizationId = normalizeNonEmptyString(authorization?.authorizationId, 'authorization.authorizationId');
  const targetUserId = normalizeNonEmptyString(authorization?.targetUserId, 'authorization.targetUserId');
  const ownerUserId = normalizeNonEmptyString(authorization?.authorizingOwnerUserId, 'authorization.authorizingOwnerUserId');
  const ownerDeviceId = normalizeNonEmptyString(authorization?.authorizingOwnerDeviceId, 'authorization.authorizingOwnerDeviceId');
  const targetMembershipGeneration = normalizePositiveInteger(
    authorization?.targetMembershipGeneration,
    'authorization.targetMembershipGeneration'
  );
  if (String(authorization.protocol) !== ROOM_ADMISSION_PROTOCOL || String(authorization.authorizationKind) !== ROOM_ADMISSION_KIND) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_AUTHORIZATION_KIND_INVALID',
      'room admission authorization protocol/kind is invalid'
    );
  }
  if (String(authorization.roomId) !== ctx.roomId) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_ROOM_MISMATCH', 'authorization room does not match mutation context');
  }
  const authorizedAt = isoTimestamp(authorization.authorizedAt, 'authorization.authorizedAt');
  requireFreshClientInstant(authorizedAt, new Date(), {
    field: 'authorization.authorizedAt',
    code: 'PRIVATE_ROOM_ADMISSION_AUTHORIZED_AT_NOT_FRESH'
  });
  if (reservedRoomMlsGroupId === null) {
    await assertRoomAdmitsAdditionalMembers(trx, { roomId: ctx.roomId });
  }
  await requireReservedGeneration(trx, {
    roomId: ctx.roomId,
    targetUserId,
    targetMembershipGeneration
  });
  const snapshot = await buildCurrentAuthorizationSnapshot(trx, {
    roomId: ctx.roomId,
    targetUserId,
    ownerUserId,
    ownerDeviceId,
    reservedRoomMlsGroupId
  });
  if (
    String(authorization.mlsGroupId) !== snapshot.mlsGroupId
    || Number(authorization.authorizingDeviceTrustEpoch) !== snapshot.deviceTrustEpoch
    || Number(authorization.authorizingOwnerMembershipGeneration) !== snapshot.ownerMembershipGeneration
    || Number(authorization.authorizingOwnerRoleEpoch) !== snapshot.ownerRoleEpoch
    || String(authorization.authorizingDevicePublicKey) !== snapshot.devicePublicKey
  ) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_AUTHORIZATION_STALE',
      'room admission authorization does not match current owner/device/group authority',
      { authorizationId, targetUserId }
    );
  }
  await assertNoPendingAuthorizationForTarget(trx, {
    roomId: ctx.roomId,
    targetUserId,
    authorizationId
  });
  const ownerAuthorityChain = await loadOwnerAuthorityChain(trx, {
    roomId: ctx.roomId,
    mlsGroupId: snapshot.mlsGroupId
  });
  const verified = await verifyRoomAdmissionAuthorizationWithChain(trx, {
    authorization,
    signature,
    signerCertificateChain: normalizedChain,
    ownerAuthorityChain
  });
  const canonical = canonicalizeRoomAdmissionAuthorization(authorization);
  if (String(verified.canonicalHash) !== String(canonical.canonicalHash)) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_CANONICAL_HASH_MISMATCH',
      'authorization verification hash does not match canonical hash'
    );
  }

  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null, reason: 'authority_mutation'
  });
  await trx
    .insertInto('private_room_admission_authorizations')
    .values(writeRecord({
      authorization_id: authorizationId,
      room_id: ctx.roomId,
      mls_group_id: base64UrlToBuffer(authorization.mlsGroupId, 'authorization.mlsGroupId'),
      target_user_id: targetUserId,
      target_membership_generation: targetMembershipGeneration,
      authorizing_owner_user_id: ownerUserId,
      authorizing_owner_device_id: ownerDeviceId,
      authorizing_device_public_key: base64UrlToBuffer(
        authorization.authorizingDevicePublicKey,
        'authorization.authorizingDevicePublicKey'
      ),
      authorizing_device_trust_epoch: Number(authorization.authorizingDeviceTrustEpoch),
      authorizing_owner_membership_generation: Number(authorization.authorizingOwnerMembershipGeneration),
      authorizing_owner_role_epoch: Number(authorization.authorizingOwnerRoleEpoch),
      canonical_authorization: base64UrlToBuffer(canonical.canonicalBytes, 'canonical.canonicalBytes'),
      canonical_authorization_hash: String(canonical.canonicalHash),
      authorization_signature: base64UrlToBuffer(signature, 'signature'),
      signer_certificate_chain_json: jsonArrayValue(normalizedChain),
      status: PENDING,
      authorized_at: toDbTimestamp(authorizedAt, 'authorizedAt'),
      created_at: nowValue(),
      updated_at: nowValue()
    }))
    .execute();
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });
  return {
    authorizationId,
    roomId: ctx.roomId,
    targetUserId,
    targetMembershipGeneration,
    canonicalHash: String(canonical.canonicalHash),
    status: PENDING
  };
}

async function lockAuthorizationById(trx, authorizationId) {
  assertAuthorityWriteTransaction(trx);
  let query = trx
    .selectFrom('private_room_admission_authorizations')
    .selectAll()
    .where('authorization_id', '=', authorizationId);
  if (isPostgres()) {
    query = query.forUpdate();
  }
  return query.executeTakeFirst();
}

export async function preparePendingRoomAdmissionAuthorizationForTargetUnderLock({
  trx,
  authorizationId,
  targetUserId,
  reservedRoomMlsGroupId = null
}) {
  if (!trx) {
    throw new TypeError('preparePendingRoomAdmissionAuthorizationForTargetUnderLock requires trx');
  }
  assertAuthorityWriteTransaction(trx);
  const normalizedAuthorizationId = normalizeNonEmptyString(authorizationId, 'authorizationId');
  const normalizedTargetUserId = normalizeNonEmptyString(targetUserId, 'targetUserId');
  const initial = await trx
    .selectFrom('private_room_admission_authorizations')
    .select(['room_id', 'target_user_id'])
    .where('authorization_id', '=', normalizedAuthorizationId)
    .executeTakeFirst();
  if (!initial || String(initial.target_user_id) !== normalizedTargetUserId) {
    throw createRoomAdmissionUnavailableError();
  }
  const roomId = String(initial.room_id);
  await ensureMutationLockRow(trx, roomId);
  const row = await lockAuthorizationById(trx, normalizedAuthorizationId);
  if (!row || String(row.room_id) !== roomId || String(row.target_user_id) !== normalizedTargetUserId) {
    throw createRoomAdmissionUnavailableError();
  }
  const room = await trx
    .selectFrom('rooms')
    .select(['id', 'status', 'is_private', 'private_room_bootstrap_state'])
    .where('id', '=', roomId)
    .executeTakeFirst();
  if (!room || String(room.status) !== 'ENABLED' || !(room.is_private === true || room.is_private === 1)) {
    throw createRoomAdmissionUnavailableError();
  }
  const expectedBootstrapState = reservedRoomMlsGroupId === null ? 'finalized' : 'pending';
  if (String(room.private_room_bootstrap_state) !== expectedBootstrapState) {
    throw createMembershipError(
      'PRIVATE_ROOM_BOOTSTRAP_STATE_MISMATCH',
      `private room bootstrap must be ${expectedBootstrapState} for this admission path`
    );
  }
  if (String(row.status) !== PENDING) {
    throw createRoomAdmissionUnavailableError();
  }
  try {
    const authorization = authorizationPayloadFromRow(row);
    const canonical = assertStoredAuthorizationCanonical(row, authorization);
    const signerCertificateChain = normalizeSignerCertificateChain(
      parseJsonArray(row.signer_certificate_chain_json, 'signer_certificate_chain_json'),
      'signer_certificate_chain_json'
    );
    const ownerAuthorityChain = await loadOwnerAuthorityChain(trx, {
      roomId,
      mlsGroupId: authorization.mlsGroupId
    });
    const signature = bufferToBase64Url(row.authorization_signature, 'authorization_signature');
    const verified = await verifyRoomAdmissionAuthorizationWithChain(trx, {
      authorization,
      signature,
      signerCertificateChain,
      ownerAuthorityChain
    });
    if (String(verified.canonicalHash) !== String(canonical.canonicalHash)) {
      throw createRoomAdmissionUnavailableError();
    }
    const snapshot = await buildCurrentAuthorizationSnapshot(trx, {
      roomId,
      targetUserId: normalizedTargetUserId,
      ownerUserId: authorization.authorizingOwnerUserId,
      ownerDeviceId: authorization.authorizingOwnerDeviceId,
      reservedRoomMlsGroupId
    });
    if (
      authorization.mlsGroupId !== snapshot.mlsGroupId
      || (reservedRoomMlsGroupId !== null
        && authorization.mlsGroupId !== normalizeNonEmptyString(reservedRoomMlsGroupId, 'reservedRoomMlsGroupId'))
      || Number(authorization.authorizingDeviceTrustEpoch) !== snapshot.deviceTrustEpoch
      || Number(authorization.authorizingOwnerMembershipGeneration) !== snapshot.ownerMembershipGeneration
      || Number(authorization.authorizingOwnerRoleEpoch) !== snapshot.ownerRoleEpoch
      || authorization.authorizingDevicePublicKey !== snapshot.devicePublicKey
    ) {
      throw createRoomAdmissionUnavailableError();
    }
    return {
      authorizationId: normalizedAuthorizationId,
      roomId,
      mlsGroupId: authorization.mlsGroupId,
      targetUserId: normalizedTargetUserId,
      targetMembershipGeneration: Number(authorization.targetMembershipGeneration),
      roomAdmissionAuthorization: {
        authorizationId: normalizedAuthorizationId,
        authorization,
        canonicalBytes: String(canonical.canonicalBytes),
        canonicalHash: String(canonical.canonicalHash),
        signature,
        signerCertificateChain,
        ownerAuthorityChain
      },
      status: PENDING
    };
  } catch (error) {
    if (error?.code === 'ROOM_ADMISSION_UNAVAILABLE') {
      throw error;
    }
    throw createRoomAdmissionUnavailableError();
  }
}

export async function getActiveRoomAdmissionAuthorizationForTargetUnderLock({
  trx,
  roomId,
  mlsGroupId,
  targetUserId
}) {
  if (!trx) {
    throw new TypeError('getActiveRoomAdmissionAuthorizationForTargetUnderLock requires trx');
  }
  assertAuthorityWriteTransaction(trx);
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedMlsGroupId = normalizeNonEmptyString(mlsGroupId, 'mlsGroupId');
  const normalizedTargetUserId = normalizeNonEmptyString(targetUserId, 'targetUserId');
  await ensureMutationLockRow(trx, normalizedRoomId);
  let memberQuery = trx
    .selectFrom('private_room_members')
    .select(['admission_authorization_id', 'membership_generation', 'membership_lifecycle_state'])
    .where('room_id', '=', normalizedRoomId)
    .where('user_id', '=', normalizedTargetUserId);
  if (isPostgres()) {
    memberQuery = memberQuery.forUpdate();
  }
  const member = await memberQuery.executeTakeFirst();
  if (!member || String(member.membership_lifecycle_state) !== ACTIVE) {
    throw createRoomAdmissionUnavailableError();
  }
  const row = await lockAuthorizationById(
    trx,
    normalizeNonEmptyString(member.admission_authorization_id, 'member.admission_authorization_id')
  );
  if (
    !row
    || String(row.status) !== ACTIVE
    || String(row.room_id) !== normalizedRoomId
    || String(row.target_user_id) !== normalizedTargetUserId
    || Number(row.target_membership_generation) !== Number(member.membership_generation)
    || bufferToBase64Url(row.mls_group_id, 'mls_group_id') !== normalizedMlsGroupId
  ) {
    throw createRoomAdmissionUnavailableError();
  }
  const authorization = authorizationPayloadFromRow(row);
  assertStoredAuthorizationCanonical(row, authorization);
  return {
    authorizationId: String(row.authorization_id),
    roomId: normalizedRoomId,
    mlsGroupId: normalizedMlsGroupId,
    targetUserId: normalizedTargetUserId,
    targetMembershipGeneration: Number(row.target_membership_generation),
    roomAdmissionAuthorization: await mapRoomAdmissionAuthorizationEvidenceRow(trx, row),
    status: ACTIVE
  };
}

export async function activateRoomAdmissionAuthorization(ctx, {
  authorizationId,
  eventId,
  targetUserId
}) {
  const trx = requireMembershipMutationContext(ctx, 'activateRoomAdmissionAuthorization');
  const normalizedAuthorizationId = normalizeNonEmptyString(authorizationId, 'authorizationId');
  const normalizedEventId = normalizePositiveInteger(eventId, 'eventId');
  const normalizedTargetUserId = normalizeNonEmptyString(targetUserId, 'targetUserId');
  const row = await lockAuthorizationById(trx, normalizedAuthorizationId);
  if (!row || String(row.room_id) !== ctx.roomId || String(row.target_user_id) !== normalizedTargetUserId) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_SCOPE_MISMATCH', 'authorization scope does not match activation request');
  }
  if (String(row.status) === ACTIVE && Number(row.activated_event_id) === normalizedEventId) {
    return {
      authorizationId: normalizedAuthorizationId,
      targetUserId: normalizedTargetUserId,
      targetMembershipGeneration: Number(row.target_membership_generation),
      eventId: normalizedEventId,
      status: ACTIVE
    };
  }
  if (String(row.status) !== PENDING) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_NOT_ACTIVATABLE', 'authorization is not pending', {
      authorizationId: normalizedAuthorizationId,
      status: row.status
    });
  }
  await requireReservedGeneration(trx, {
    roomId: ctx.roomId,
    targetUserId: normalizedTargetUserId,
    targetMembershipGeneration: Number(row.target_membership_generation)
  });
  const event = await trx
    .selectFrom('e2ee_group_events')
    .select(['event_id', 'room_id', 'mls_group_id', 'admission_authorization_id', 'authenticated_data_json'])
    .where('event_id', '=', normalizedEventId)
    .executeTakeFirst();
  const eventAuthenticatedData = event
    ? parseJsonObject(event.authenticated_data_json, 'event.authenticated_data_json')
    : null;
  if (
    !event
    || String(event.room_id) !== ctx.roomId
    || bufferToBase64Url(event.mls_group_id, 'event.mls_group_id') !== bufferToBase64Url(row.mls_group_id, 'row.mls_group_id')
    || String(event.admission_authorization_id) !== normalizedAuthorizationId
    || String(eventAuthenticatedData.admissionAuthorizationId) !== normalizedAuthorizationId
    || String(eventAuthenticatedData.admissionAuthorizationHash) !== String(row.canonical_authorization_hash)
  ) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_ACTIVATION_EVENT_MISMATCH', 'activation event is outside authorization scope');
  }
  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null, reason: 'authority_mutation'
  });
  const result = await trx
    .updateTable('private_room_admission_authorizations')
    .set({
      status: ACTIVE,
      activated_event_id: normalizedEventId,
      activated_at: nowValue(),
      updated_at: nowValue()
    })
    .where('authorization_id', '=', normalizedAuthorizationId)
    .where('status', '=', PENDING)
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) {
    throw createMembershipError(
      'PRIVATE_ROOM_ADMISSION_ACTIVATION_RACE',
      'authorization was activated or ended concurrently'
    );
  }
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });
  return {
    authorizationId: normalizedAuthorizationId,
    targetUserId: normalizedTargetUserId,
    targetMembershipGeneration: Number(row.target_membership_generation),
    eventId: normalizedEventId,
    status: ACTIVE
  };
}

export async function revokeRoomAdmissionAuthorization(ctx, {
  authorizationId,
  eventId = null
}) {
  const trx = requireMembershipMutationContext(ctx, 'revokeRoomAdmissionAuthorization');
  const normalizedAuthorizationId = normalizeNonEmptyString(authorizationId, 'authorizationId');
  const normalizedEventId = eventId === null ? null : normalizePositiveInteger(eventId, 'eventId');
  const row = await lockAuthorizationById(trx, normalizedAuthorizationId);
  if (!row || String(row.room_id) !== ctx.roomId) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_NOT_FOUND', 'authorization was not found in the mutation room');
  }
  if (String(row.status) === REVOKED) {
    return { authorizationId: normalizedAuthorizationId, status: REVOKED };
  }
  if (String(row.status) !== PENDING && String(row.status) !== ACTIVE) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_NOT_REVOCABLE', 'authorization is not pending or active', {
      authorizationId: normalizedAuthorizationId,
      status: row.status
    });
  }
  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null,
    reason: eventId === null ? 'security_cutoff' : 'authority_mutation'
  });
  const result = await trx
    .updateTable('private_room_admission_authorizations')
    .set({
      status: REVOKED,
      revoked_event_id: normalizedEventId,
      revoked_at: nowValue(),
      updated_at: nowValue()
    })
    .where('authorization_id', '=', normalizedAuthorizationId)
    .where('status', 'in', [PENDING, ACTIVE])
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_REVOKE_RACE', 'authorization changed concurrently');
  }
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });
  return { authorizationId: normalizedAuthorizationId, status: REVOKED };
}

export async function revokeActiveRoomAdmissionAuthorizationForMember(ctx, {
  userId,
  eventId
}) {
  const trx = requireMembershipMutationContext(ctx, 'revokeActiveRoomAdmissionAuthorizationForMember');
  const normalizedUserId = normalizeNonEmptyString(userId, 'userId');
  const member = await trx
    .selectFrom('private_room_members')
    .select(['admission_authorization_id'])
    .where('room_id', '=', ctx.roomId)
    .where('user_id', '=', normalizedUserId)
    .executeTakeFirst();
  if (!member) {
    throw createMembershipError('PRIVATE_ROOM_MEMBER_NOT_FOUND', 'member authorization binding was not found');
  }
  return revokeRoomAdmissionAuthorization(ctx, {
    authorizationId: String(member.admission_authorization_id),
    eventId
  });
}

export async function attachRoomAdmissionAuthorizationEvidenceToEvents(queryDb, events) {
  if (!Array.isArray(events) || events.length === 0) {
    return events;
  }
  const authorizationIdByEventIndex = events.map((event) => (
    event !== null
    && typeof event === 'object'
    && event.eventKind === 'mls_commit'
    && typeof event.authenticatedDataJson?.admissionAuthorizationId === 'string'
      ? event.authenticatedDataJson.admissionAuthorizationId
      : null
  ));
  const authorizationIds = [...new Set(authorizationIdByEventIndex.filter((value) => value !== null))];
  if (authorizationIds.length === 0) {
    return events;
  }
  const rows = await queryDb
    .selectFrom('private_room_admission_authorizations')
    .selectAll()
    .where('authorization_id', 'in', authorizationIds)
    .execute();
  const evidenceEntries = await Promise.all(rows.map(async (row) => [
    String(row.authorization_id),
    await mapRoomAdmissionAuthorizationEvidenceRow(queryDb, row)
  ]));
  const evidenceByAuthorizationId = new Map(evidenceEntries);
  return events.map((event, index) => {
    const authorizationId = authorizationIdByEventIndex[index];
    if (authorizationId === null) {
      return event;
    }
    const evidence = evidenceByAuthorizationId.get(authorizationId);
    if (!evidence) {
      throw createMembershipError(
        'PRIVATE_ROOM_ADMISSION_EVIDENCE_MISSING',
        'MLS commit references an admission authorization row that no longer exists',
        { authorizationId, eventId: event.eventId }
      );
    }
    return { ...event, roomAdmissionAuthorization: evidence };
  });
}

export async function attachRoomAdmissionAuthorizationEvidenceToEvent(queryDb, event) {
  if (event === null || event === undefined) {
    return event;
  }
  const [attached] = await attachRoomAdmissionAuthorizationEvidenceToEvents(queryDb, [event]);
  return attached;
}

export async function attachOwnerRoleTransitionEvidenceToEvents(queryDb, events) {
  if (!Array.isArray(events) || events.length === 0) {
    return events;
  }
  const transitionEventIds = events
    .filter((event) => event?.eventKind === 'owner_role_transition')
    .map((event) => Number(event.eventId));
  const rows = transitionEventIds.length === 0
    ? []
    : await queryDb
      .selectFrom('private_room_owner_role_transitions')
      .select(['event_id', 'detached_signature', 'signer_certificate_chain_json'])
      .where('event_id', 'in', transitionEventIds)
      .execute();
  const evidenceByEventId = new Map(rows.map((row) => [Number(row.event_id), {
    ownerRoleTransitionSignature: normalizeNonEmptyString(row.detached_signature, 'detached_signature'),
    ownerRoleTransitionSignerCertificateChain: normalizeSignerCertificateChain(
      parseJsonArray(row.signer_certificate_chain_json, 'signer_certificate_chain_json'),
      'signer_certificate_chain_json'
    )
  }]));
  return events.map((event) => {
    if (event?.eventKind !== 'owner_role_transition') {
      return {
        ...event,
        ownerRoleTransitionSignature: null,
        ownerRoleTransitionSignerCertificateChain: null
      };
    }
    const evidence = evidenceByEventId.get(Number(event.eventId));
    if (!evidence) {
      throw createMembershipError(
        'PRIVATE_ROOM_OWNER_TRANSITION_EVIDENCE_MISSING',
        'owner-role-transition event is missing detached signature evidence',
        { eventId: event.eventId }
      );
    }
    return { ...event, ...evidence };
  });
}

export async function attachOwnerRoleTransitionEvidenceToEvent(queryDb, event) {
  if (event === null || event === undefined) {
    return event;
  }
  const [attached] = await attachOwnerRoleTransitionEvidenceToEvents(queryDb, [event]);
  return attached;
}

export async function createPrivateRoomAdmissionAuthorizationChallenges({
  roomId,
  ownerUserId,
  ownerDeviceId,
  targetUserIds,
  authorizedAt = new Date()
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  const normalizedOwnerDeviceId = normalizeNonEmptyString(ownerDeviceId, 'ownerDeviceId');
  const targets = normalizePrivateRoomAdmissionTargetUserIds(targetUserIds, 'targetUserIds');
  if (targets.includes(normalizedOwnerUserId)) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_OWNER_TARGET', 'owner cannot invite themselves to a finalized room');
  }
  const authorizedAtIso = isoTimestamp(authorizedAt, 'authorizedAt');
  const result = await withPrivateRoomMembershipMutation({
    roomId: normalizedRoomId,
    operationId: `room-admission-challenge:${crypto.randomUUID()}`,
    operationKind: 'room_admission_challenge',
    actorUserId: normalizedOwnerUserId,
    actorDeviceId: normalizedOwnerDeviceId,
    evidence: { targetUserIds: targets },
    fn: async (ctx) => {
      const room = await ctx.trx
        .selectFrom('rooms')
        .select(['id', 'status', 'is_private', 'private_room_bootstrap_state', 'private_room_kind'])
        .where('id', '=', normalizedRoomId)
        .executeTakeFirst();
      if (
        !room
        || String(room.status) !== 'ENABLED'
        || !(room.is_private === true || room.is_private === 1)
        || String(room.private_room_bootstrap_state) !== 'finalized'
      ) {
        throw createMembershipError(
          'PRIVATE_ROOM_ADMISSION_ROOM_NOT_FINALIZED',
          'room admission can only target finalized enabled private rooms',
          { roomId: normalizedRoomId }
        );
      }
      await assertRoomAdmitsAdditionalMembers(ctx.trx, { roomId: normalizedRoomId });
      const challenges = [];
      for (const targetUserId of targets) {
        challenges.push(await createRoomAdmissionAuthorizationChallenge(ctx, {
          targetUserId,
          ownerUserId: normalizedOwnerUserId,
          ownerDeviceId: normalizedOwnerDeviceId,
          authorizedAt: authorizedAtIso
        }));
      }
      await insertStrictAudit(ctx.trx, {
        actorUserId: normalizedOwnerUserId,
        action: 'PRIVATE_ROOM_ADMISSION_CHALLENGE_CREATE',
        targetType: 'private_room',
        targetId: normalizedRoomId,
        data: {
          ownerDeviceId: normalizedOwnerDeviceId,
          targetUserIds: targets,
          authorizationIds: challenges.map((challenge) => challenge.authorizationId),
          privateRoomKind: String(room.private_room_kind)
        }
      });
      return {
        roomId: normalizedRoomId,
        ownerUserId: normalizedOwnerUserId,
        ownerDeviceId: normalizedOwnerDeviceId,
        challenges
      };
    }
  });
  return {
    roomId: result.roomId,
    ownerUserId: result.ownerUserId,
    ownerDeviceId: result.ownerDeviceId,
    challenges: result.challenges
  };
}

function normalizeSignedRoomAdmissionAuthorizationEntries(entries) {
  assertPrivateRoomAdmissionBatchSize(entries, 'signedRoomAdmissionAuthorizations');
  const seenAuthorizationIds = new Set();
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`signedRoomAdmissionAuthorizations[${index}] must be an object`);
    }
    const authorization = entry.authorization;
    if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) {
      throw new TypeError(`signedRoomAdmissionAuthorizations[${index}].authorization must be an object`);
    }
    const authorizationId = normalizeNonEmptyString(
      authorization.authorizationId,
      `signedRoomAdmissionAuthorizations[${index}].authorization.authorizationId`
    );
    if (seenAuthorizationIds.has(authorizationId)) {
      throw createMembershipError('PRIVATE_ROOM_ADMISSION_DUPLICATE', 'signed authorizations must be unique', {
        authorizationId
      });
    }
    seenAuthorizationIds.add(authorizationId);
    return {
      authorization,
      signature: normalizeNonEmptyString(entry.signature, `signedRoomAdmissionAuthorizations[${index}].signature`),
      signerCertificateChain: normalizeSignerCertificateChain(
        entry.signerCertificateChain,
        `signedRoomAdmissionAuthorizations[${index}].signerCertificateChain`
      )
    };
  });
}

export async function authorizePrivateRoomMemberAdmission({
  operationId = crypto.randomUUID(),
  roomId,
  ownerUserId,
  ownerDeviceId,
  signedRoomAdmissionAuthorizations
}) {
  const normalizedRoomId = normalizeNonEmptyString(roomId, 'roomId');
  const normalizedOwnerUserId = normalizeNonEmptyString(ownerUserId, 'ownerUserId');
  const normalizedOwnerDeviceId = normalizeNonEmptyString(ownerDeviceId, 'ownerDeviceId');
  const signedEntries = normalizeSignedRoomAdmissionAuthorizationEntries(signedRoomAdmissionAuthorizations);
  const targetUserIds = signedEntries.map((entry, index) => {
    const authorization = entry.authorization;
    if (String(authorization.roomId) !== normalizedRoomId) {
      throw createMembershipError('PRIVATE_ROOM_ADMISSION_ROOM_MISMATCH', 'signed authorization room does not match request');
    }
    if (String(authorization.authorizingOwnerUserId) !== normalizedOwnerUserId) {
      throw createMembershipError('PRIVATE_ROOM_ADMISSION_OWNER_MISMATCH', 'signed authorization owner does not match request');
    }
    if (String(authorization.authorizingOwnerDeviceId) !== normalizedOwnerDeviceId) {
      throw createMembershipError(
        'PRIVATE_ROOM_ADMISSION_OWNER_DEVICE_MISMATCH',
        'signed authorization owner device does not match request'
      );
    }
    return normalizeNonEmptyString(
      authorization.targetUserId,
      `signedRoomAdmissionAuthorizations[${index}].authorization.targetUserId`
    );
  });
  return withPrivateRoomMembershipMutation({
    roomId: normalizedRoomId,
    operationId,
    operationKind: 'room_admission',
    actorUserId: normalizedOwnerUserId,
    actorDeviceId: normalizedOwnerDeviceId,
    evidence: {
      targetUserIds,
      authorizationIds: signedEntries.map((entry) => String(entry.authorization.authorizationId))
    },
    fn: async (ctx) => {
      const authorizations = [];
      for (const entry of signedEntries) {
        authorizations.push(await storeSignedRoomAdmissionAuthorization(ctx, entry));
      }
      return {
        roomId: normalizedRoomId,
        admissionOperationId: ctx.operationId,
        authorizations
      };
    }
  });
}

export async function endPendingRoomAdmissionAuthorization(ctx, { targetUserId }) {
  const trx = requireMembershipMutationContext(ctx, 'endPendingRoomAdmissionAuthorization');
  const target = normalizeNonEmptyString(targetUserId, 'targetUserId');
  const actor = normalizeNonEmptyString(ctx.actorUserId, 'actorUserId');
  const self = actor === target;
  if (ctx.operationKind !== (self ? 'self_leave' : 'remove_member')) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_END_FORBIDDEN', 'Invitation operation does not match the actor');
  }
  const room = await trx.selectFrom('rooms')
    .select(['status', 'is_private', 'private_room_bootstrap_state', 'private_room_kind'])
    .where('id', '=', ctx.roomId).executeTakeFirst();
  if (!room || room.status !== 'ENABLED' || !(room.is_private === true || room.is_private === 1)) {
    throw createRoomAdmissionUnavailableError();
  }
  if (room.private_room_bootstrap_state !== 'finalized') {
    throw createMembershipError('PRIVATE_ROOM_BOOTSTRAP_STATE_MISMATCH', 'Private conversation is still being created');
  }
  const disposition = self ? DECLINED : CANCELED;
  if (!self) {
    try {
      await getActiveOwnerMembershipForUpdate(trx, { roomId: ctx.roomId, ownerUserId: actor });
    } catch (error) {
      if (error.code !== 'PRIVATE_ROOM_ADMISSION_OWNER_NOT_ACTIVE_OWNER') throw error;
      throw createMembershipError('PRIVATE_ROOM_ADMISSION_END_FORBIDDEN', 'Only the invitee or an active owner can end this invitation');
    }
  }
  let query = trx.selectFrom('private_room_admission_authorizations').selectAll()
    .where('room_id', '=', ctx.roomId).where('target_user_id', '=', target);
  if (isPostgres()) query = query.forUpdate();
  const pending = await query.where('status', '=', PENDING).limit(1).executeTakeFirst();
  const row = pending ?? await query.orderBy('target_membership_generation', 'desc').limit(1).executeTakeFirst();
  const dto = value => ({ roomId: ctx.roomId, authorizationId: String(value.authorization_id), targetUserId: target, disposition });
  if (!row || row.status !== PENDING) {
    if (row?.status === disposition) return dto(row);
    if (row?.status === ACTIVE) {
      throw createMembershipError('PRIVATE_ROOM_ADMISSION_ALREADY_ACCEPTED', 'This invitation was already accepted');
    }
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_NOT_PENDING', 'No pending invitation exists');
  }
  await cancelHeldRoomTurnsInTransaction(trx, {
    roomIds: [ctx.roomId], transitionId: ctx.transitionId ?? null, reason: 'authority_mutation'
  });
  const result = await trx.updateTable('private_room_admission_authorizations')
    .set({ status: disposition, revoked_at: nowValue(), updated_at: nowValue() })
    .where('authorization_id', '=', row.authorization_id).where('status', '=', PENDING).executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) {
    throw createMembershipError('PRIVATE_ROOM_ADMISSION_END_RACE', 'Invitation changed concurrently');
  }
  if (room.private_room_kind === DIRECT_PRIVATE_ROOM_KIND) {
    await trx.updateTable('rooms').set({ dm_pair_key: null }).where('id', '=', ctx.roomId).execute();
  }
  await advanceRoomAuthorityRevisionInTransaction(trx, { roomIds: [ctx.roomId] });
  return dto(row);
}

import { parseUuidId as requireUuid, parseUuidId, parseServerProfileId, parseBase64UrlId } from '../../shared/idFamilyContract.mjs';
import { db } from './kyselyDb.js';
import { getServerProfileId } from './e2eeServerProfileDb.js';
import { allRooms } from './mediasoup/roomManager.js';
import { MEDIA_E2EE_VERSION, MEDIA_PRODUCER_BINDING_FIELDS } from '../../shared/mediaE2eeContract.mjs';

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MEDIA_SURFACE_TYPES = new Set(['room_media', 'screen_share']);

function bindingError(message) {
  return new Error(`Encrypted media producer binding ${message}`);
}

function staleBinding(message) {
  return Object.assign(new Error(`Encrypted media producer binding ${message}`), { code: 'E2EE_MEDIA_PRODUCER_BINDING_STALE' });
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) throw bindingError(`${field} is invalid`);
  return value;
}



function requireKeyBytes(value, field, length) {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value) || Buffer.from(value, 'base64url').length !== length) {
    throw bindingError(`${field} is invalid`);
  }
  return value;
}

export function normalizeMediaProducerBinding(appData) {
  if (!appData || typeof appData !== 'object' || Array.isArray(appData)) throw bindingError('is missing');
  const binding = Object.fromEntries(MEDIA_PRODUCER_BINDING_FIELDS.map((field) => [field, appData[field]]));
  for (const field of MEDIA_PRODUCER_BINDING_FIELDS) {
    if (!Object.hasOwn(appData, field)) throw bindingError(`is missing ${field}`);
  }
  if (binding.version !== MEDIA_E2EE_VERSION) throw bindingError('version is not supported');
  if (!MEDIA_SURFACE_TYPES.has(binding.mediaSurfaceType)) throw bindingError('mediaSurfaceType is invalid');
  return Object.freeze({
    version: MEDIA_E2EE_VERSION,
    serverProfileId: parseServerProfileId(binding.serverProfileId, 'serverProfileId'),
    roomId: parseUuidId(binding.roomId, 'roomId'),
    roomIncarnationId: requireUuid(binding.roomIncarnationId, 'roomIncarnationId'),
    mlsGroupId: parseBase64UrlId(binding.mlsGroupId, 'mlsGroupId'),
    mediaSurfaceType: binding.mediaSurfaceType,
    mediaSurfaceId: parseUuidId(binding.mediaSurfaceId, 'mediaSurfaceId'),
    senderDeviceId: requireUuid(binding.senderDeviceId, 'senderDeviceId'),
    mediaStreamId: requireUuid(binding.mediaStreamId, 'mediaStreamId'),
    kind: requireString(binding.kind, 'kind'),
    codec: requireString(binding.codec, 'codec').toLowerCase(),
    frameKeyPublicKey: requireKeyBytes(binding.frameKeyPublicKey, 'frameKeyPublicKey', 32),
    frameKeyCertificate: requireKeyBytes(binding.frameKeyCertificate, 'frameKeyCertificate', 64)
  });
}

export async function verifyMediaProducerBinding({ socketDeviceId, appData, roomId, mediaSurfaceType, mediaSurfaceId, kind, codec }) {
  const binding = normalizeMediaProducerBinding(appData);
  if (binding.senderDeviceId !== socketDeviceId) throw bindingError('senderDeviceId must match the socket device');
  if (binding.roomId !== roomId || binding.mediaSurfaceType !== mediaSurfaceType || binding.mediaSurfaceId !== mediaSurfaceId
      || binding.kind !== kind || binding.codec !== codec) {
    throw bindingError('does not match the produce request');
  }
  const serverProfileId = await getServerProfileId();
  if (binding.serverProfileId !== serverProfileId) throw bindingError('serverProfileId does not match this server');
  const scope = await db().selectFrom('e2ee_room_authority_scopes').select(['room_incarnation_id', 'retired_at'])
    .where('server_profile_id', '=', serverProfileId).where('room_id', '=', roomId).executeTakeFirst();
  if (!scope || scope.retired_at != null || String(scope.room_incarnation_id) !== binding.roomIncarnationId) {
    throw staleBinding('roomIncarnationId is not the current room incarnation');
  }
  const group = await db().selectFrom('e2ee_conversation_groups').select('mls_group_id')
    .where('room_id', '=', roomId).executeTakeFirst();
  if (!group || Buffer.from(group.mls_group_id).toString('base64url') !== binding.mlsGroupId) {
    throw staleBinding('mlsGroupId is not the current room MLS group');
  }
  for (const sfuRoom of allRooms.values()) {
    for (const producer of sfuRoom?._producers?.values?.() || []) {
      if (producer?.appData?.mediaStreamId === binding.mediaStreamId) throw bindingError('mediaStreamId is already active');
    }
  }
  return binding;
}

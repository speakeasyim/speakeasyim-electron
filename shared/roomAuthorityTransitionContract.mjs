import { parseUuidId as id, parseBetterAuthId, parseServerProfileId, parsePeerId, parseBase64UrlId } from './idFamilyContract.mjs';
import { assertAuthorityCounter } from './authorityValueContract.mjs';
import { assertRoomAuthorityPreparation, assertRoomAuthorityPreparedTarget, assertRoomAuthorityReceipt, assertRoomAuthorityRosterContext, isRoomMlsStateRefusalCode } from './e2eeDeliveryContract.mjs';

export const AUTHORITY_TRANSITION_ID_FIELDS = Object.freeze(['operationId', 'transitionId', 'expectedTransitionRevision']);
export const AUTHORITY_TRANSITION_ENVELOPE_FIELDS = Object.freeze(['serverProfileId', 'requesterDeviceId']);
export const AUTHORITY_TRANSITION_REQUEST_FIELDS = Object.freeze({
  e2eeAcquireAuthorityTransition: Object.freeze([...AUTHORITY_TRANSITION_ENVELOPE_FIELDS, 'operationId', 'roomId', 'intentKind', 'target']),
  e2eeGetAuthorityTransition: Object.freeze([...AUTHORITY_TRANSITION_ENVELOPE_FIELDS, 'operationId']),
  e2eeSealAuthorityTransition: Object.freeze([...AUTHORITY_TRANSITION_ENVELOPE_FIELDS, ...AUTHORITY_TRANSITION_ID_FIELDS, 'roomIncarnationId', 'preparedTarget']),
  e2eeCancelAuthorityTransition: Object.freeze([...AUTHORITY_TRANSITION_ENVELOPE_FIELDS, ...AUTHORITY_TRANSITION_ID_FIELDS, 'stage'])
});
export const AUTHORITY_TRANSITION_CHANGED_FIELDS = Object.freeze(['serverProfileId', 'operationId', 'transitionId', 'transitionRevision']);
export const AUTHORITY_INTENT_TARGET_FIELDS = Object.freeze({
  room_enrollment: ['authorizationId', 'localStateLost'], room_pending_add: ['authorizationId'], room_member_remove: ['targetUserId'],
  room_device_remove: ['targetDeviceId'], room_self_update: [], room_self_remove: [], room_drain_remove: ['pendingSelfRemoveIds'],
  room_identity_replace_join: ['replacementId'], room_identity_replace_remove: ['replacementId'],
  room_external_join_publish: [], room_protocol_control: ['eventKind']
});
export const AUTHORITY_EXECUTOR_FIELDS = Object.freeze(['userId', 'deviceId', 'connectionId']);
export const AUTHORITY_BASELINE_FIELDS = Object.freeze(['roomMlsGroupId', 'roomMlsEpoch', 'serverAuthorityRevision', 'membershipAuthority', 'roomSequence', 'externalJoinPublication']);
const common = ['serverProfileId', 'operationId', 'transitionId', 'roomId', 'roomIncarnationId', 'transitionRevision', 'serverAuthorityRevision', 'ticket', 'intentKind', 'executionKind', 'state', 'expiresAt'];
export const AUTHORITY_TRANSITION_RESPONSE_FIELDS = Object.freeze({
  not_found: ['serverProfileId', 'operationId', 'state'], queued: common,
  held: [...common, 'executor', 'baseline'], prepared: [...common, 'executor', 'baseline', 'preparation'],
  sealed: [...common, 'executor', 'baseline', 'preparation', 'preparedTarget'],
  committed: [...common, 'preparedTarget', 'acceptedReceipt', 'terminalAt'],
  rejected: [...common, 'reason', 'stage', 'terminalAt'], cancelled: [...common, 'reason', 'stage', 'terminalAt'], expired: [...common, 'reason', 'stage', 'terminalAt']
});
export const ROOM_AUTHORITY_PREPARE_REFUSAL_FIELDS = Object.freeze(['outcome', 'code', 'authorityTransition', 'details']);
export const ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE = 'E2EE_ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING';
export function isRoomAuthorityPrepareRefusalCode(code) {
  return isRoomMlsStateRefusalCode(code) || code === ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE;
}
export function assertRoomAuthorityPrepareRefusal(value) {
  assertAuthorityExactObject(value, ROOM_AUTHORITY_PREPARE_REFUSAL_FIELDS, 'room authority prepare refusal');
  if (value.outcome !== 'refused' || !isRoomAuthorityPrepareRefusalCode(value.code)) throw new Error('Invalid room authority prepare refusal outcome');
  const transition = assertAuthorityTransitionResponse(value.authorityTransition);
  if (transition.state !== 'rejected' || transition.stage !== 'prepare' || transition.reason !== value.code) throw new Error('Invalid room authority prepare refusal transition');
  if (value.code === ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE) {
    assertAuthorityExactObject(value.details, ['replacementId', 'deviceId'], 'room authority replacement refusal details');
    id(value.details.replacementId, 'replacement');
    id(value.details.deviceId, 'device');
  }
  return value;
}
export function assertAuthorityExactObject(value, fields, label) {
  if (!fields || !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field))) throw new Error(`Invalid ${label} fields`);
  return value;
}
function string(value, label) { if (typeof value !== 'string' || !value.length) throw new Error(`Invalid ${label}`); }
function integer(value, label) { if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`); }
export function assertAuthorityIntentTarget(kind, target) {
  assertAuthorityExactObject(target, AUTHORITY_INTENT_TARGET_FIELDS[kind], 'authority intent target');
  if (Object.hasOwn(target, 'authorizationId') && !(kind === 'room_enrollment' && target.authorizationId === null)) id(target.authorizationId, 'authorization');
  if (kind === 'room_enrollment' && typeof target.localStateLost !== 'boolean') throw new Error('Invalid enrollment local state flag');
  if (Object.hasOwn(target, 'targetUserId')) parseBetterAuthId(target.targetUserId, 'target user');
  for (const field of ['targetDeviceId', 'replacementId']) if (Object.hasOwn(target, field)) id(target[field], field);
  if (kind === 'room_drain_remove') { if (!Array.isArray(target.pendingSelfRemoveIds) || !target.pendingSelfRemoveIds.length) throw new Error('Invalid self remove IDs'); target.pendingSelfRemoveIds.forEach(value => id(value, 'self remove')); if (target.pendingSelfRemoveIds.some((value, index, values) => index > 0 && values[index - 1] >= value)) throw new Error('Noncanonical self remove IDs'); }
  if (kind === 'room_protocol_control' && !['history_request', 'history_grant', 'owner_role_transition'].includes(target.eventKind)) throw new Error('Invalid protocol control kind');
  return target;
}
export function assertAuthorityTransitionRequest(event, value) {
  assertAuthorityExactObject(value, AUTHORITY_TRANSITION_REQUEST_FIELDS[event], event); parseServerProfileId(value.serverProfileId, 'profile'); id(value.requesterDeviceId, 'device'); id(value.operationId, 'operation');
  if (event === 'e2eeAcquireAuthorityTransition') { id(value.roomId, 'room'); assertAuthorityIntentTarget(value.intentKind, value.target); }
  if (Object.hasOwn(value, 'transitionId')) { id(value.transitionId, 'transition'); assertAuthorityCounter(value.expectedTransitionRevision); }
  if (Object.hasOwn(value, 'roomIncarnationId')) id(value.roomIncarnationId, 'incarnation');
  if (Object.hasOwn(value, 'stage')) string(value.stage, 'stage');
  return value;
}
export function assertAuthorityBaseline(value) {
  assertAuthorityExactObject(value, AUTHORITY_BASELINE_FIELDS, 'authority baseline'); assertAuthorityCounter(value.serverAuthorityRevision);
  if (value.roomMlsGroupId !== null) {
    parseBase64UrlId(value.roomMlsGroupId, 'room group'); integer(value.roomMlsEpoch, 'room epoch');
    assertRoomAuthorityRosterContext(value.membershipAuthority);
    if (value.membershipAuthority.groupContext.mlsGroupId !== value.roomMlsGroupId) throw new Error('Baseline room context differs from room group');
  }
  else if (value.roomMlsEpoch !== null || value.membershipAuthority !== null) throw new Error('Absent room baseline has membership authority');
  if (value.roomSequence !== null) integer(value.roomSequence, 'room sequence');
  if (value.externalJoinPublication !== null) { const publication = value.externalJoinPublication; assertAuthorityExactObject(publication, ['publicationId', 'epoch', 'groupInfo', 'ratchetTree'], 'external join publication'); id(publication.publicationId, 'publication'); integer(publication.epoch, 'publication epoch'); bytes(publication.groupInfo, 'group info'); if (publication.ratchetTree !== null) bytes(publication.ratchetTree, 'ratchet tree'); }
  return value;
}
export function assertAuthorityTransitionChanged(value) { assertAuthorityExactObject(value, AUTHORITY_TRANSITION_CHANGED_FIELDS, 'authority notification'); parseServerProfileId(value.serverProfileId, 'profile'); id(value.operationId, 'operation'); id(value.transitionId, 'transition'); assertAuthorityCounter(value.transitionRevision); return value; }
export function assertAuthorityTransitionResponse(value) {
  assertAuthorityExactObject(value, AUTHORITY_TRANSITION_RESPONSE_FIELDS[value?.state], 'authority response'); parseServerProfileId(value.serverProfileId, 'profile'); id(value.operationId, 'operation');
  if (value.state === 'not_found') return value;
  id(value.transitionId, 'transition'); id(value.roomIncarnationId, 'incarnation'); for (const field of ['transitionRevision', 'serverAuthorityRevision', 'ticket']) assertAuthorityCounter(value[field]);
  if (!AUTHORITY_INTENT_TARGET_FIELDS[value.intentKind]) throw new Error('Invalid authority intent');
  id(value.roomId, 'room');
  if ((value.executionKind === null) !== (value.expiresAt === null)) throw new Error('Authority deadline must exist exactly when the turn was granted');
  if (value.expiresAt !== null) timestamp(value.expiresAt, 'expiry');
  const kinds = value.intentKind === 'room_enrollment' ? ['room_bootstrap', 'room_external_join', 'room_enrollment_satisfied'] : value.intentKind === 'room_device_remove' ? ['room_device_remove', 'room_device_remove_satisfied'] : value.intentKind === 'room_drain_remove' ? ['room_drain_remove', 'room_drain_remove_satisfied'] : [value.intentKind];
  if (value.state === 'queued' ? value.executionKind !== null : value.executionKind !== null && !kinds.includes(value.executionKind)) throw new Error('Invalid selected execution kind');
  if (['held', 'prepared', 'sealed', 'committed'].includes(value.state) && value.executionKind === null) throw new Error('Granted transition lacks execution kind');
  if (['rejected', 'cancelled', 'expired'].includes(value.state)) { string(value.reason, 'terminal reason'); string(value.stage, 'terminal stage'); }
  if (Object.hasOwn(value, 'terminalAt')) timestamp(value.terminalAt, 'terminal time');
  if (Object.hasOwn(value, 'executor')) { assertAuthorityExactObject(value.executor, AUTHORITY_EXECUTOR_FIELDS, 'executor'); parseBetterAuthId(value.executor.userId, 'executor user'); id(value.executor.deviceId, 'executor device'); parsePeerId(value.executor.connectionId, 'executor connection'); assertAuthorityBaseline(value.baseline); }
  if (Object.hasOwn(value, 'preparation')) assertRoomAuthorityPreparation(value.executionKind, value.preparation);
  if (Object.hasOwn(value, 'preparedTarget') && !(value.state === 'committed' && value.preparedTarget === null)) assertRoomAuthorityPreparedTarget(value.executionKind, value.preparedTarget);
  if (value.state === 'committed') {
    const receipt = value.acceptedReceipt;
    assertRoomAuthorityReceipt(value.executionKind, receipt);
    for (const field of ['serverProfileId', 'operationId', 'transitionId', 'roomIncarnationId']) if (receipt[field] !== value[field]) throw new Error('Accepted authority receipt identity mismatch');
  }
  return value;
}

function bytes(value, label) { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`Invalid ${label}`); }
function timestamp(value, label) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error(`Invalid ${label}`); }
export const ROOM_AUTHORITY_HELD_TURN_LIFETIME_MS = 60000;
export const ROOM_CAPTURE_CANCEL_REASONS = Object.freeze(['authority_mutation', 'security_cutoff']);
export function isRoomCaptureCancellation(error) {
  return error?.code === 'E2EE_AUTHORITY_TRANSITION_CANCELLED' && ROOM_CAPTURE_CANCEL_REASONS.includes(error.details?.reason);
}

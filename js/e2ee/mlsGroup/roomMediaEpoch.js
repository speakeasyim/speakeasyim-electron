import { base64UrlDecode } from './encoding.js';
import {
    requireArray, requireExactObject, requirePlainObject, requireString, requireWireInteger
} from './wireValidation.js';

export const ROOM_MEDIA_EPOCH_REQUEST_FIELDS = Object.freeze([
    'deviceId',
    'identityAuthority',
    'mlsGroupId',
    'roomId',
    'roomIncarnationId'
]);
export const ROOM_MEDIA_EPOCH_FIELDS = Object.freeze([
    'baseKey',
    'epoch',
    'mlsGroupId',
    'roomIncarnationId',
    'roster'
]);
export const ROOM_MEDIA_ROSTER_ENTRY_FIELDS = Object.freeze([
    'deviceId',
    'leafIndex',
    'signaturePublicKey',
    'userId'
]);
export const ROOM_MEDIA_BASE_KEY_BYTES = 32;
export const ROOM_EVENT_LISTENER_FIELDS = Object.freeze(['RoomEpochChanged', 'RoomLeft']);
export const ROOM_EPOCH_CHANGED_FIELDS = Object.freeze(['epoch', 'mediaEpoch', 'mlsGroupId', 'roomId', 'roomIncarnationId']);
export const ROOM_EPOCH_CHANGED_MEDIA_EPOCH_FIELDS = Object.freeze(['baseKey', 'roster']);
export const ROOM_LEFT_FIELDS = Object.freeze(['cause', 'refusalCode', 'roomId', 'roomIncarnationId']);
export const ROOM_LEFT_CAUSES = Object.freeze(['reset', 'resync', 'removed', 'join-failed', 'session-cleared']);
const ROOM_MEDIA_SIGNATURE_PUBLIC_KEY_BYTES = 32;
const MLS_LEAF_INDEX_MAX = 0xffffffff;

function requireBase64UrlBytes(value, byteLength, fieldName) {
    const encoded = requireString(value, fieldName);
    if (base64UrlDecode(encoded, fieldName).length !== byteLength) {
        throw new Error(`[MLSGroupManager] ${fieldName} must be ${byteLength} bytes`);
    }
    return encoded;
}

function normalizeRosterEntry(entry, index) {
    const fieldName = `roomMediaEpoch.roster[${index}]`;
    requireExactObject(entry, ROOM_MEDIA_ROSTER_ENTRY_FIELDS, fieldName);
    return Object.freeze({
        leafIndex: requireWireInteger(entry.leafIndex, `${fieldName}.leafIndex`, { max: MLS_LEAF_INDEX_MAX }),
        userId: requireString(entry.userId, `${fieldName}.userId`),
        deviceId: requireString(entry.deviceId, `${fieldName}.deviceId`),
        signaturePublicKey: requireBase64UrlBytes(
            entry.signaturePublicKey,
            ROOM_MEDIA_SIGNATURE_PUBLIC_KEY_BYTES,
            `${fieldName}.signaturePublicKey`
        )
    });
}

function normalizeRoster(value, localDeviceId) {
    const roster = requireArray(value, 'roomMediaEpoch.roster').map(normalizeRosterEntry);
    const deviceIds = new Set();
    roster.forEach((entry, index) => {
        if (index > 0 && entry.leafIndex <= roster[index - 1].leafIndex) {
            throw new Error('[MLSGroupManager] roomMediaEpoch.roster must be strictly ordered by leafIndex');
        }
        if (deviceIds.has(entry.deviceId)) {
            throw new Error('[MLSGroupManager] roomMediaEpoch.roster must not repeat a deviceId');
        }
        deviceIds.add(entry.deviceId);
    });
    if (!deviceIds.has(localDeviceId)) {
        throw new Error('[MLSGroupManager] roomMediaEpoch.roster must contain the exporting device');
    }
    return Object.freeze(roster);
}

export function normalizeRoomMediaEpoch(value, request) {
    requireExactObject(value, ROOM_MEDIA_EPOCH_FIELDS, 'roomMediaEpoch');
    if (value.roomIncarnationId !== request.roomIncarnationId) {
        throw new Error('[MLSGroupManager] roomMediaEpoch.roomIncarnationId does not match the request');
    }
    if (value.mlsGroupId !== request.mlsGroupId) {
        throw new Error('[MLSGroupManager] roomMediaEpoch.mlsGroupId does not match the request');
    }
    return Object.freeze({
        roomIncarnationId: request.roomIncarnationId,
        mlsGroupId: request.mlsGroupId,
        epoch: requireWireInteger(value.epoch, 'roomMediaEpoch.epoch'),
        baseKey: requireBase64UrlBytes(value.baseKey, ROOM_MEDIA_BASE_KEY_BYTES, 'roomMediaEpoch.baseKey'),
        roster: normalizeRoster(value.roster, request.deviceId)
    });
}

export async function exportRoomMediaEpoch(worker, request) {
    requireExactObject(request, ROOM_MEDIA_EPOCH_REQUEST_FIELDS, 'roomMediaEpochRequest');
    const normalizedRequest = Object.freeze({
        deviceId: requireString(request.deviceId, 'roomMediaEpochRequest.deviceId'),
        roomId: requireString(request.roomId, 'roomMediaEpochRequest.roomId'),
        roomIncarnationId: requireString(request.roomIncarnationId, 'roomMediaEpochRequest.roomIncarnationId'),
        identityAuthority: requirePlainObject(request.identityAuthority, 'roomMediaEpochRequest.identityAuthority'),
        mlsGroupId: requireString(request.mlsGroupId, 'roomMediaEpochRequest.mlsGroupId')
    });
    if (normalizedRequest.identityAuthority.roomId !== normalizedRequest.roomId) {
        throw new Error('[MLSGroupManager] roomMediaEpochRequest.identityAuthority.roomId does not match roomId');
    }
    return normalizeRoomMediaEpoch(await worker.exportRoomMediaEpoch(normalizedRequest), normalizedRequest);
}

import { workerLossLogLevel } from '../client-v2/shared/preconditionErrorCodes.js';
import {
    MEDIA_E2EE_VERSION,
    extractMediaMetadataFromAppData,
    normalizeMediaMetadata,
    requireExactApiInput,
    requirePlainObject,
    requireSafeInteger,
    requireString,
    requireSupportedCodec,
    requireSurfaceType
} from './mediaEncryption/wireValidation.js';
import { normalizeErrorForDiagnostics } from './mediaEncryption/diagnostics.js';
import { MEDIA_OPERATION_REFUSED_EVENT, decodeMediaOperationRefusalEnvelope } from '../../shared/mediaOperationRefusalContract.mjs';
import {
    ROOM_EPOCH_CHANGED_FIELDS,
    ROOM_EPOCH_CHANGED_MEDIA_EPOCH_FIELDS,
    ROOM_LEFT_CAUSES,
    ROOM_LEFT_FIELDS,
    ROOM_MEDIA_BASE_KEY_BYTES,
    ROOM_MEDIA_ROSTER_ENTRY_FIELDS
} from './mlsGroup/roomMediaEpoch.js';
import {
    base64UrlToBytes,
    bytesToBase64Url,
    decryptMediaFrameV2,
    encodeFrameKeyCertificatePayload,
    encryptMediaFrameV2
} from './mediaEncryption/frameV2.js';

import { mediaResult } from '../client-v2/shared/createOwnerMedia.js';

const endedRoomKeyErrors = new WeakMap();

const SOURCE = 'client-v2-e2ee-media-encryption-manager';
const DIAGNOSTIC_EVENT_LIMIT = 80;
const TRANSFORM_CONTROLLER_METHODS = Object.freeze([
    'assertTransformSupport',
    'getDiagnostics',
    'setTransformTimingEnabled',
    'setReceiverDiagnosticEventAuthority',
    'installRoomKeys',
    'leaveRoomKeys',
    'setReceiverVerification',
    'listRoomAttachments',
    'clearAttachments',
    'destroy'
]);

function requireFunction(value, fieldName) {
    if (typeof value !== 'function') {
        throw new Error(`[MediaEncryptionManager] ${fieldName} is required`);
    }
    return value;
}

function requireMediaTransformController(controller) {
    if (!controller || typeof controller !== 'object' || Array.isArray(controller)) {
        throw new Error('[MediaEncryptionManager] mediaTransformController is required');
    }
    for (const methodName of TRANSFORM_CONTROLLER_METHODS) {
        requireFunction(controller[methodName], `mediaTransformController.${methodName}`);
    }
    return controller;
}

function requireExactFields(value, fields, fieldName) {
    requirePlainObject(value, fieldName);
    const keys = Object.keys(value).sort();
    if (keys.length !== fields.length || keys.some((key, index) => key !== fields[index])) {
        throw new Error(`[MediaEncryptionManager] ${fieldName} has an invalid shape`);
    }
    return value;
}

function normalizeRoster(value) {
    if (!Array.isArray(value) || value.length === 0) {
        throw new Error('[MediaEncryptionManager] RoomEpochChanged.mediaEpoch.roster must be a non-empty array');
    }
    const byDeviceId = new Map();
    for (const [index, entry] of value.entries()) {
        const fieldName = `RoomEpochChanged.mediaEpoch.roster[${index}]`;
        requireExactFields(entry, ROOM_MEDIA_ROSTER_ENTRY_FIELDS, fieldName);
        const deviceId = requireString(entry.deviceId, `${fieldName}.deviceId`);
        if (byDeviceId.has(deviceId)) {
            throw new Error('[MediaEncryptionManager] RoomEpochChanged roster repeats a device');
        }
        byDeviceId.set(deviceId, Object.freeze({
            deviceId,
            userId: requireString(entry.userId, `${fieldName}.userId`),
            leafIndex: requireSafeInteger(entry.leafIndex, `${fieldName}.leafIndex`),
            signaturePublicKey: requireString(entry.signaturePublicKey, `${fieldName}.signaturePublicKey`)
        }));
    }
    return byDeviceId;
}

function normalizeRoomEpochChanged(roomId, event) {
    requireExactFields(event, ROOM_EPOCH_CHANGED_FIELDS, 'RoomEpochChanged');
    if (requireString(event.roomId, 'RoomEpochChanged.roomId') !== roomId) {
        throw new Error('[MediaEncryptionManager] RoomEpochChanged was delivered to another room listener');
    }
    requireExactFields(event.mediaEpoch, ROOM_EPOCH_CHANGED_MEDIA_EPOCH_FIELDS, 'RoomEpochChanged.mediaEpoch');
    const baseKey = base64UrlToBytes(
        requireString(event.mediaEpoch.baseKey, 'RoomEpochChanged.mediaEpoch.baseKey'),
        'RoomEpochChanged.mediaEpoch.baseKey'
    );
    if (baseKey.byteLength !== ROOM_MEDIA_BASE_KEY_BYTES) {
        throw new Error('[MediaEncryptionManager] RoomEpochChanged baseKey must be 32 bytes');
    }
    return Object.freeze({
        roomIncarnationId: requireString(event.roomIncarnationId, 'RoomEpochChanged.roomIncarnationId'),
        mlsGroupId: requireString(event.mlsGroupId, 'RoomEpochChanged.mlsGroupId'),
        entry: Object.freeze({
            epoch: requireSafeInteger(event.epoch, 'RoomEpochChanged.epoch'),
            baseKey,
            rosterByDeviceId: normalizeRoster(event.mediaEpoch.roster)
        })
    });
}

function normalizeRoomLeft(roomId, event) {
    requireExactFields(event, ROOM_LEFT_FIELDS, 'RoomLeft');
    if (requireString(event.roomId, 'RoomLeft.roomId') !== roomId) {
        throw new Error('[MediaEncryptionManager] RoomLeft was delivered to another room listener');
    }
    if (!ROOM_LEFT_CAUSES.includes(event.cause)) {
        throw new Error('[MediaEncryptionManager] RoomLeft.cause is not supported');
    }
    return Object.freeze({
        roomIncarnationId: event.roomIncarnationId === null
            ? null
            : requireString(event.roomIncarnationId, 'RoomLeft.roomIncarnationId'),
        cause: event.cause
    });
}

function roomKeysEndedError(roomId, cause) {
    const error = Object.assign(new Error(`[MediaEncryptionManager] room media keys ended: ${cause}`), {
        code: 'E2EE_ROOM_MEDIA_KEYS_ENDED',
        roomId,
        roomLeftCause: cause
    });
    endedRoomKeyErrors.set(error, roomId);
    return error;
}

function zeroFill(entry) {
    entry?.baseKey.fill(0);
}



export class MediaEncryptionManager {
    constructor(dependencies) {
        requirePlainObject(dependencies, 'dependencies');
        if (!dependencies.logger?.client) {
            throw new Error('[MediaEncryptionManager] logger.client is required');
        }
        if (!dependencies.socketGateway || typeof dependencies.socketGateway.request !== 'function') {
            throw new Error('[MediaEncryptionManager] socketGateway.request is required');
        }
        this.source = SOURCE;
        this.logger = dependencies.logger;
        this.socketGateway = dependencies.socketGateway;
        this.getDeviceIdentityManager = requireFunction(
            dependencies.getDeviceIdentityManager,
            'getDeviceIdentityManager'
        );
        this.getMLSGroupManager = requireFunction(dependencies.getMLSGroupManager, 'getMLSGroupManager');
        this.mediaTransformController = requireMediaTransformController(dependencies.mediaTransformController);
        this._rooms = new Map();
        this._bindings = new WeakMap();
        this._lastError = null;
        this._keyEvents = [];
        this._keyEventCount = 0;
    }

    _room(roomId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        let room = this._rooms.get(normalizedRoomId);
        if (room) return room;
        const manager = this.getMLSGroupManager();
        if (!manager || typeof manager.subscribeRoomEvents !== 'function'
            || typeof manager.ensureRoomConversationGroup !== 'function') {
            throw new Error('[MediaEncryptionManager] MLSGroupManager room event API is required');
        }
        room = { roomId: normalizedRoomId, ring: null, ready: null, endpoints: new Set(), operations: new Set(), incarnation: null, superseded: new Set(), unsubscribe: null };
        this._rooms.set(normalizedRoomId, room);
        try {
            room.unsubscribe = requireFunction(
                manager.subscribeRoomEvents(normalizedRoomId, Object.freeze({
                    RoomEpochChanged: (event) => this._handleRoomEpochChanged(room, event),
                    RoomLeft: (event) => this._handleRoomLeft(room, event)
                })),
                'subscribeRoomEvents unsubscribe'
            );
        } catch (error) {
            this._rooms.delete(normalizedRoomId);
            throw error;
        }
        return room;
    }

    _handleRoomEpochChanged(room, event) {
        if (this._rooms.get(room.roomId) !== room) return;
        this._applyRoomEpoch(room, normalizeRoomEpochChanged(room.roomId, event));
    }

    _handleRoomLeft(room, event) {
        if (this._rooms.get(room.roomId) !== room) return;
        const { cause, roomIncarnationId } = normalizeRoomLeft(room.roomId, event);
        if (roomIncarnationId !== null && room.superseded.has(roomIncarnationId)) return;
        if (cause === 'join-failed' && room.ring) {
            this._recordKeyEvent('room-join-failed-keys-retained', {
                roomId: room.roomId, mlsGroupId: room.ring.mlsGroupId, epoch: room.ring.current.epoch
            });
            return;
        }
        if (cause === 'resync') {
            this._wipeRoomKeysForResync(room);
            return;
        }
        this._endRoomKeys(room, cause);
    }

    _wipeRoomKeysForResync(room) {
        const ring = room.ring;
        room.ring = null;
        if (ring) {
            zeroFill(ring.current);
            zeroFill(ring.previous);
            this.mediaTransformController.leaveRoomKeys(room.roomId);
        }
        this._recordKeyEvent('room-keys-resync-wiped', { roomId: room.roomId, endpointCount: room.endpoints.size });
        if (room.operations.size > 0 || room.endpoints.size > 0) this._reenterRoomAfterResync(room);
    }

    _reenterRoomAfterResync(room) {
        Promise.resolve().then(() => {
            if (this._rooms.get(room.roomId) !== room) throw roomKeysEndedError(room.roomId, 'session-cleared');
            if (room.operations.size === 0 && room.endpoints.size === 0) throw roomKeysEndedError(room.roomId, 'room-left');
            return this.enterRoom(room.roomId);
        }).then((result) => {
            if (result.disposition === 'refused') return;
            this._recordKeyEvent('room-resync-reentered', { roomId: room.roomId, epoch: result.currentEpoch });
        }, (error) => {
            if (this.isRoomKeysEnded(error, room.roomId)) {
                this._recordKeyEvent('room-resync-reentry-ended', { roomId: room.roomId, cause: error.roomLeftCause });
                return;
            }
            this.setLastError(normalizeErrorForDiagnostics(error));
            this.logger.client[workerLossLogLevel(error)]('[MediaEncryptionManager] room resync re-entry failed', { roomId: room.roomId, error });
            if (this._rooms.get(room.roomId) === room) this._endRoomKeys(room, 'resync-reentry-failed');
        });
    }

    _applyRoomEpoch(room, { roomIncarnationId, mlsGroupId, entry }) {
        if (room.superseded.has(roomIncarnationId)) {
            zeroFill(entry);
            return;
        }
        if (room.incarnation !== null && room.incarnation !== roomIncarnationId) {
            room.superseded.add(room.incarnation);
            const replaced = [...room.operations].filter(operation => operation.incarnation !== null && operation.incarnation !== roomIncarnationId);
            for (const operation of replaced) room.operations.delete(operation);
            this._closeEndpoints(room, replaced, 'room-group-replaced');
        }
        room.incarnation = roomIncarnationId;
        for (const operation of room.operations) operation.incarnation = roomIncarnationId;
        const ring = room.ring;
        if (ring && ring.roomIncarnationId === roomIncarnationId && ring.mlsGroupId === mlsGroupId) {
            if (entry.epoch <= ring.current.epoch) {
                zeroFill(entry);
                this._recordKeyEvent('room-epoch-ignored', {
                    roomId: room.roomId, mlsGroupId, epoch: entry.epoch, currentEpoch: ring.current.epoch
                });
                return;
            }
            zeroFill(ring.previous);
            ring.previous = ring.current;
            ring.current = entry;
        } else {
            if (ring) {
                zeroFill(ring.current);
                zeroFill(ring.previous);
                room.ring = null;
                this.mediaTransformController.leaveRoomKeys(room.roomId);
                this._closeRoomEndpoints(room, 'room-group-replaced');
            }
            room.ring = { roomIncarnationId, mlsGroupId, current: entry, previous: null };
            const stale = [...room.endpoints].filter(endpoint => endpoint.roomIncarnationId !== roomIncarnationId || endpoint.mlsGroupId !== mlsGroupId);
            for (const endpoint of stale) room.endpoints.delete(endpoint);
            this._closeEndpoints(room, stale, 'room-group-replaced');
        }
        this._recordKeyEvent('room-epoch-installed', {
            roomId: room.roomId,
            roomIncarnationId,
            mlsGroupId,
            epoch: entry.epoch,
            previousEpoch: room.ring.previous?.epoch ?? null
        });
        for (const attachment of this.mediaTransformController.listRoomAttachments(room.roomId)) {
            if (attachment.direction === 'recv') {
                this._verifyReceiver(room, attachment);
            }
        }
        this.mediaTransformController.installRoomKeys(this.getRoomKeyRing(room.roomId));
        for (const endpoint of room.endpoints) {
            this._installEndpointKey(room, endpoint);
        }
        if (room.ready) {
            const ready = room.ready;
            room.ready = null;
            ready.resolve(this.getRoomKeyRingSnapshot(room.roomId));
        }
    }

    _endRoomKeys(room, cause) {
        const ring = room.ring;
        room.ring = null;
        if (ring) {
            zeroFill(ring.current);
            zeroFill(ring.previous);
            this.mediaTransformController.leaveRoomKeys(room.roomId);
        }
        const operations = [...room.operations];
        room.operations.clear();
        this._closeEndpoints(room, operations, cause);
        this._recordKeyEvent('room-left', { roomId: room.roomId, cause });
        if (room.ready) {
            const ready = room.ready;
            room.ready = null;
            ready.reject(roomKeysEndedError(room.roomId, cause));
        }
        this._closeRoomEndpoints(room, cause);
    }

    _closeRoomEndpoints(room, cause) {
        const endpoints = [...room.endpoints];
        room.endpoints.clear();
        this._closeEndpoints(room, endpoints, cause);
    }

    _closeEndpoints(room, endpoints, cause) {
        for (const endpoint of endpoints) {
            try {
                endpoint.close(cause);
            } catch (error) {
                this.setLastError(normalizeErrorForDiagnostics(error));
                this.logger.client.error('[MediaEncryptionManager] room media endpoint close failed', {
                    roomId: room.roomId, cause, error
                });
            }
        }
    }

    _installEndpointKey(room, endpoint) {
        const ring = room.ring;
        if (!endpoint.installKey || !ring
            || endpoint.roomIncarnationId !== ring.roomIncarnationId || endpoint.mlsGroupId !== ring.mlsGroupId) {
            return;
        }
        const install = Object.freeze({
            roomIncarnationId: ring.roomIncarnationId,
            mlsGroupId: ring.mlsGroupId,
            epoch: ring.current.epoch,
            keyBase64Url: bytesToBase64Url(ring.current.baseKey)
        });
        const fail = (error) => {
            if (!room.endpoints.has(endpoint)) return;
            room.endpoints.delete(endpoint);
            this.setLastError(normalizeErrorForDiagnostics(error));
            this.logger.client.error('[MediaEncryptionManager] native media key install failed', {
                roomId: room.roomId, epoch: install.epoch, error
            });
            endpoint.close('native-key-install-failed');
        };
        let installing;
        try {
            installing = Promise.resolve(endpoint.installKey(install));
        } catch (error) {
            installing = Promise.reject(error);
        }
        installing.then((installed) => {
            if (installed !== true) {
                fail(new Error('[MediaEncryptionManager] native sender refused the room media key'));
            }
        }, fail);
    }

    _verifyReceiver(room, attachment) {
        const park = (reason, level = 'debug') => {
            this.mediaTransformController.setReceiverVerification({
                attachmentId: attachment.attachmentId,
                verifiedDeviceSignaturePublicKey: null,
                signingPublicKeyBytes: null
            });
            this.logger.client[level]('[MediaEncryptionManager] receiver parked', {
                roomId: room.roomId,
                attachmentId: attachment.attachmentId,
                senderDeviceId: attachment.metadata.senderDeviceId,
                reason
            });
        };
        const ring = room.ring;
        const metadata = attachment.metadata;
        if (!ring || metadata.roomIncarnationId !== ring.roomIncarnationId || metadata.mlsGroupId !== ring.mlsGroupId) {
            park('binding-not-current-room-group');
            return;
        }
        const entry = ring.current;
        const sender = entry.rosterByDeviceId.get(metadata.senderDeviceId);
        if (!sender) {
            park('sender-not-in-current-roster');
            return;
        }
        if (sender.userId !== attachment.producerOwnerUserId) {
            park('sender-user-does-not-match-sfu-owner', 'error');
            return;
        }
        if (attachment.verifiedDeviceSignaturePublicKey === sender.signaturePublicKey) {
            return;
        }
        Promise.resolve().then(() => this._identity().worker.verifyDeviceSignature({
            devicePublicKey: sender.signaturePublicKey,
            payload: bytesToBase64Url(encodeFrameKeyCertificatePayload(metadata)),
            signature: metadata.frameKeyCertificate
        })).then((result) => {
            if (room.ring?.current !== entry) return;
            if (result?.verified !== true) {
                throw new Error('[MediaEncryptionManager] media frame key certificate is invalid');
            }
            this.mediaTransformController.setReceiverVerification({
                attachmentId: attachment.attachmentId,
                verifiedDeviceSignaturePublicKey: sender.signaturePublicKey,
                signingPublicKeyBytes: base64UrlToBytes(metadata.frameKeyPublicKey, 'frameKeyPublicKey')
            });
        }).catch((error) => {
            this.setLastError(normalizeErrorForDiagnostics(error));
            if (room.ring?.current !== entry) {
                this.logger.client.debug('[MediaEncryptionManager] superseded receiver certificate check failed', error);
                return;
            }
            park(`certificate-verification-failed: ${error?.message || String(error)}`, workerLossLogLevel(error));
        });
    }

    _identity() {
        const deviceIdentityManager = this.getDeviceIdentityManager();
        if (!deviceIdentityManager || typeof deviceIdentityManager.getReadyScope !== 'function') {
            throw new Error('[MediaEncryptionManager] DeviceIdentityManager is unavailable');
        }
        const scope = deviceIdentityManager.getReadyScope();
        const worker = deviceIdentityManager.getWorkerClient();
        if (!worker || typeof worker.signDevicePayload !== 'function' || typeof worker.verifyDeviceSignature !== 'function') {
            throw new Error('[MediaEncryptionManager] E2EE MLS worker signing API is unavailable');
        }
        return { scope, worker };
    }

    _recordKeyEvent(stage, details) {
        this._keyEventCount += 1;
        const event = Object.freeze({ sequence: this._keyEventCount, capturedAt: new Date().toISOString(), stage, ...details });
        this._keyEvents = [...this._keyEvents, event].slice(-DIAGNOSTIC_EVENT_LIMIT);
        this.logger.client.debug('[MediaEncryptionManager] media key event', event);
    }

    enterRoom(roomId) {
        const room = this._room(roomId);
        const readiness = this.whenRoomKeysReady(room.roomId).then(
            () => null,
            (error) => error
        );
        return this.getMLSGroupManager().ensureRoomConversationGroup(room.roomId, {
            reason: 'media',
            onRetired: () => { throw roomKeysEndedError(room.roomId, 'room-left'); }
        }).then(async (result) => {
            if (this._rooms.get(room.roomId) !== room) throw roomKeysEndedError(room.roomId, 'session-cleared');
            if (result.outcome === 'refused') {
                this._endRoomKeys(room, 'removed');
                await readiness;
                return mediaResult('refused', 'server-refused');
            }
            const error = await readiness;
            if (error) throw error;
            if (this._rooms.get(room.roomId) !== room) throw roomKeysEndedError(room.roomId, 'session-cleared');
            const keys = this.getRoomKeyRingSnapshot(room.roomId);
            if (!keys) throw roomKeysEndedError(room.roomId, 'room-left');
            return keys;
        });
    }

    isRoomKeysEnded(error, roomId) { return endedRoomKeyErrors.get(error) === roomId; }

    whenRoomKeysReady(roomId) {
        const room = this._room(roomId);
        if (room.ring) {
            return Promise.resolve(this.getRoomKeyRingSnapshot(room.roomId));
        }
        if (!room.ready) {
            let resolve;
            let reject;
            const promise = new Promise((resolvePromise, rejectPromise) => {
                resolve = resolvePromise;
                reject = rejectPromise;
            });
            room.ready = { promise, resolve, reject };
        }
        return room.ready.promise;
    }

    registerRoomOperation(input) {
        requireExactApiInput(input, ['close', 'roomId'], 'registerRoomOperation input');
        const room = this._room(input.roomId);
        const operation = { close: requireFunction(input.close, 'close'), incarnation: room.ring?.roomIncarnationId ?? null };
        room.operations.add(operation);
        return () => {
            room.operations.delete(operation);
        };
    }

    registerRoomEndpoint(input) {
        requireExactApiInput(
            input,
            input?.installKey === undefined
                ? ['close', 'mlsGroupId', 'roomId', 'roomIncarnationId']
                : ['close', 'installKey', 'mlsGroupId', 'roomId', 'roomIncarnationId'],
            'registerRoomEndpoint input'
        );
        const room = this._room(input.roomId);
        const endpoint = Object.freeze({
            roomIncarnationId: requireString(input.roomIncarnationId, 'roomIncarnationId'),
            mlsGroupId: requireString(input.mlsGroupId, 'mlsGroupId'),
            close: requireFunction(input.close, 'close'),
            installKey: input.installKey === undefined ? null : requireFunction(input.installKey, 'installKey')
        });
        const ring = room.ring;
        if (!ring || ring.roomIncarnationId !== endpoint.roomIncarnationId || ring.mlsGroupId !== endpoint.mlsGroupId) {
            throw roomKeysEndedError(room.roomId, ring ? 'room-group-replaced' : 'not-entered');
        }
        room.endpoints.add(endpoint);
        this._installEndpointKey(room, endpoint);
        return () => {
            room.endpoints.delete(endpoint);
        };
    }

    async createMediaProducerBinding(input) {
        requireExactApiInput(
            input,
            ['codec', 'kind', 'mediaSurfaceId', 'mediaSurfaceType', 'roomId'],
            'createMediaProducerBinding input'
        );
        const room = this._rooms.get(requireString(input.roomId, 'roomId'));
        const ring = room?.ring;
        if (!ring) {
            throw roomKeysEndedError(input.roomId, 'not-entered');
        }
        const { scope, worker } = this._identity();
        const senderDeviceId = requireString(scope.deviceId, 'scope.deviceId');
        const kind = requireString(input.kind, 'kind');
        const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
        const unsignedMetadata = {
            version: MEDIA_E2EE_VERSION,
            serverProfileId: requireString(scope.serverProfileId, 'scope.serverProfileId'),
            roomId: room.roomId,
            roomIncarnationId: ring.roomIncarnationId,
            mlsGroupId: ring.mlsGroupId,
            mediaSurfaceType: requireSurfaceType(input.mediaSurfaceType, 'mediaSurfaceType'),
            mediaSurfaceId: requireString(input.mediaSurfaceId, 'mediaSurfaceId'),
            senderDeviceId,
            mediaStreamId: crypto.randomUUID(),
            kind,
            codec: requireSupportedCodec({ codec: input.codec, kind }),
            frameKeyPublicKey: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))),
            frameKeyCertificate: 'pending'
        };
        const signed = await worker.signDevicePayload({
            deviceId: senderDeviceId,
            payload: bytesToBase64Url(encodeFrameKeyCertificatePayload(unsignedMetadata))
        });
        if (signed?.deviceId !== senderDeviceId) {
            throw new Error('[MediaEncryptionManager] frame key certificate signer does not match sender');
        }
        const metadata = normalizeMediaMetadata({
            ...unsignedMetadata,
            frameKeyCertificate: requireString(signed.signature, 'frameKeyCertificate')
        });
        const signingPrivateKeyBytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
        const currentRing = this._rooms.get(room.roomId)?.ring;
        if (!currentRing || currentRing.roomIncarnationId !== metadata.roomIncarnationId
            || currentRing.mlsGroupId !== metadata.mlsGroupId) {
            signingPrivateKeyBytes.fill(0);
            throw roomKeysEndedError(room.roomId, currentRing ? 'room-group-replaced' : 'room-left');
        }
        const binding = Object.freeze({ metadata });
        this._bindings.set(binding, { signingPrivateKeyBytes, consumed: false });
        return binding;
    }

    discardProducerBinding(binding) {
        const record = this._bindings.get(binding);
        if (!record) throw new TypeError('Media producer binding has no original owner');
        if (record.signingPrivateKeyBytes) record.signingPrivateKeyBytes.fill(0);
        record.signingPrivateKeyBytes = null;
        record.consumed = true;
    }

    consumeProducerBinding(binding) {
        const record = this._bindings.get(binding);
        if (!record) {
            throw new Error('[MediaEncryptionManager] media producer binding was not minted by this manager');
        }
        if (record.consumed) {
            throw new Error('[MediaEncryptionManager] media producer binding is single-use');
        }
        record.consumed = true;
        const signingPrivateKeyBytes = record.signingPrivateKeyBytes;
        record.signingPrivateKeyBytes = null;
        return Object.freeze({ metadata: binding.metadata, signingPrivateKeyBytes });
    }

    verifyReceiverAttachment(input) {
        requireExactApiInput(
            input,
            ['attachmentId', 'metadata', 'producerOwnerUserId', 'roomId'],
            'verifyReceiverAttachment input'
        );
        const room = this._room(input.roomId);
        this._verifyReceiver(room, {
            attachmentId: requireString(input.attachmentId, 'attachmentId'),
            metadata: normalizeMediaMetadata(input.metadata),
            producerOwnerUserId: requireString(input.producerOwnerUserId, 'producerOwnerUserId'),
            verifiedDeviceSignaturePublicKey: null
        });
    }

    getRoomKeyRing(roomId) {
        const room = this._rooms.get(requireString(roomId, 'roomId'));
        const ring = room?.ring;
        if (!ring) return null;
        return Object.freeze({
            roomId: room.roomId,
            roomIncarnationId: ring.roomIncarnationId,
            mlsGroupId: ring.mlsGroupId,
            current: Object.freeze({ epoch: ring.current.epoch, keyBytes: ring.current.baseKey }),
            previous: ring.previous
                ? Object.freeze({ epoch: ring.previous.epoch, keyBytes: ring.previous.baseKey })
                : null
        });
    }

    getRoomKeyRingSnapshot(roomId) {
        const room = this._rooms.get(requireString(roomId, 'roomId'));
        const ring = room?.ring;
        if (!ring) return null;
        return Object.freeze({
            roomId: room.roomId,
            roomIncarnationId: ring.roomIncarnationId,
            mlsGroupId: ring.mlsGroupId,
            currentEpoch: ring.current.epoch,
            previousEpoch: ring.previous?.epoch ?? null,
            rosterDeviceIds: Object.freeze([...ring.current.rosterByDeviceId.keys()].sort())
        });
    }

    async requestConsumerKeyFrame(input) {
        requireExactApiInput(input, ['consumerId', 'roomId'], 'requestConsumerKeyFrame input');
        const connectionLease = this.socketGateway.captureConnectionLease(
            this.socketGateway.getState().connectionGeneration
        );
        const request = {
            roomId: requireString(input.roomId, 'roomId'),
            consumerId: requireString(input.consumerId, 'consumerId')
        };
        const response = await this.socketGateway.request('requestConsumerKeyFrame', request, { owner: this.source, connectionLease });
        this.socketGateway.assertConnectionLease(connectionLease, 'request requestConsumerKeyFrame settlement');
        requirePlainObject(response, 'requestConsumerKeyFrame response');
        if (response.event === MEDIA_OPERATION_REFUSED_EVENT) return decodeMediaOperationRefusalEnvelope(response, 'requestConsumerKeyFrame', request);
        if (response.event !== 'consumerKeyFrameRequested') {
            throw new Error('[MediaEncryptionManager] expected consumerKeyFrameRequested response');
        }
        return requirePlainObject(response.data, 'consumerKeyFrameRequested data');
    }

    requireMetadataFromAppData(appData) {
        return extractMediaMetadataFromAppData(appData);
    }

    getLocalDeviceId() {
        return requireString(this._identity().scope.deviceId, 'scope.deviceId');
    }

    getDiagnostics() {
        return Object.freeze({
            ...this.mediaTransformController.getDiagnostics(),
            source: this.source,
            rooms: Object.freeze([...this._rooms.keys()].sort()
                .map((roomId) => this.getRoomKeyRingSnapshot(roomId) ?? Object.freeze({ roomId, entered: false }))),
            lastError: this._lastError,
            mediaKeyFlow: Object.freeze({
                eventCount: this._keyEventCount,
                recentEvents: Object.freeze([...this._keyEvents])
            })
        });
    }

    setLastError(error) {
        this._lastError = error;
    }

    recordMediaKeyDiagnostic(stage, details = {}) {
        this._recordKeyEvent(requireString(stage, 'stage'), details);
    }

    setTransformTimingEnabled(enabled) {
        this.mediaTransformController.setTransformTimingEnabled(enabled);
    }

    setReceiverDiagnosticEventAuthority(attachmentId, authority) {
        this.mediaTransformController.setReceiverDiagnosticEventAuthority(attachmentId, authority);
    }




    clearSessionState() {
        const rooms = [...this._rooms.values()];
        this._rooms.clear();
        const errors = [];
        for (const room of rooms) {
            try {
                room.unsubscribe();
            } catch (error) {
                errors.push(error);
            }
            this._endRoomKeys(room, 'session-cleared');
        }
        try {
            this.mediaTransformController.clearAttachments();
        } catch (error) {
            errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, '[MediaEncryptionManager] media session state teardown failed');
    }

    destroy() {
        const errors = [];
        try {
            this.clearSessionState();
        } catch (error) {
            errors.push(error);
        }
        try {
            this.mediaTransformController.destroy();
        } catch (error) {
            errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, '[MediaEncryptionManager] destroy failed');
    }
}

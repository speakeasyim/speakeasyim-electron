import {
    E2EE_PROTOCOL,
    RESPONSE_EVENTS,
    ROOM_EPHEMERAL_AAD_FIELDS,
    ROOM_EPHEMERAL_EVENT_VERSION,
    ROOM_EPHEMERAL_EXPORT_LABEL,
    ROOM_EPHEMERAL_MAX_AGE_MS,
    ROOM_EPHEMERAL_REPLAY_CACHE_MAX_PER_ROOM,
    assertExactObjectFields,
    base64UrlDecode,
    base64UrlEncode,
    canonicalJson,
    requirePlainObject,
    requireSafeInteger,
    requireString
} from './contracts.js';
import { parseJson } from './normalizers.js';

export class EphemeralRoomEvents {
    constructor({ logger, getIdentity, getMLSGroupManager, localTypingContext, request, publishConversationEvent, captureSessionLease, assertSessionLease } = {}) {
        for (const [name, value] of Object.entries({
            getIdentity,
            getMLSGroupManager,
            localTypingContext,
            request,
            publishConversationEvent,
            captureSessionLease,
            assertSessionLease
        })) {
            if (typeof value !== 'function') {
                throw new Error(`[EphemeralRoomEvents] ${name} is required`);
            }
        }
        this.logger = logger;
        this._getIdentity = getIdentity;
        this._getMLSGroupManager = getMLSGroupManager;
        this._localTypingContext = localTypingContext;
        this._request = request;
        this._publishConversationEvent = publishConversationEvent;
        this._captureSessionLease = captureSessionLease;
        this._assertSessionLease = assertSessionLease;
        this._roomEphemeralKeys = new Map();
        this._seenPacketIvsByRoomId = new Map();
    }

    clear() {
        this._roomEphemeralKeys.clear();
        this._seenPacketIvsByRoomId.clear();
    }

    retireRoomStateForRuntimeReset({ roomId }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        this._seenPacketIvsByRoomId.delete(normalizedRoomId);
        for (const [key, value] of this._roomEphemeralKeys) {
            if (value.roomId === normalizedRoomId) {
                this._roomEphemeralKeys.delete(key);
            }
        }
    }

    async send(roomId, visibleEventType, payload) {
        const sessionLease = this._captureSessionLease(roomId);
        const normalizedVisibleEventType = requireString(visibleEventType, 'visibleEventType');
        requirePlainObject(payload, 'ephemeral payload');
        if (normalizedVisibleEventType !== 'typing') {
            throw new Error(`[ConversationCryptoManager] unsupported ephemeral visibleEventType: ${normalizedVisibleEventType}`);
        }
        const context = this._localTypingContext(roomId);
        const derived = await this._roomEphemeralKey({
            worker: context.worker,
            deviceId: context.scope.deviceId,
            serverProfileId: context.base.serverProfileId,
            roomId: context.roomId,
            mlsGroupId: context.group.mlsGroupId,
            epoch: requireSafeInteger(context.group.epoch, 'group.epoch'),
            identityAuthority: context.identityAuthority
        }, sessionLease);
        this._assertSessionLease(sessionLease, 'ephemeral send after key');
        const createdAt = new Date().toISOString();
        const aad = Object.freeze({
            protocol: context.base.protocol,
            serverProfileId: context.base.serverProfileId,
            roomId: context.roomId,
            mlsGroupId: context.group.mlsGroupId,
            epoch: derived.epoch,
            visibleEventType: normalizedVisibleEventType,
            senderUserId: requireString(context.scope.userId, 'scope.userId'),
            senderDeviceId: requireString(context.scope.deviceId, 'scope.deviceId'),
            createdAt
        });
        const aadBytes = new TextEncoder().encode(canonicalJson(aad, ROOM_EPHEMERAL_AAD_FIELDS));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertextBytes = new Uint8Array(await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: aadBytes },
            derived.key,
            new TextEncoder().encode(canonicalJson({
                version: ROOM_EPHEMERAL_EVENT_VERSION,
                visibleEventType: normalizedVisibleEventType,
                payload
            }, ['version', 'visibleEventType', 'payload']))
        ));
        this._assertSessionLease(sessionLease, 'ephemeral send after encryption');
        const packed = new Uint8Array(iv.length + ciphertextBytes.length);
        packed.set(iv, 0);
        packed.set(ciphertextBytes, iv.length);
        const response = await this._request('e2eeSendEphemeralRoomEvent', {
            ...context.base,
            roomId: context.roomId,
            mlsGroupId: context.group.mlsGroupId,
            epoch: derived.epoch,
            visibleEventType: normalizedVisibleEventType,
            senderDeviceId: context.scope.deviceId,
            ciphertext: base64UrlEncode(packed),
            authenticatedData: base64UrlEncode(aadBytes)
        }, RESPONSE_EVENTS.ephemeralEventSent);
        this._assertSessionLease(sessionLease, 'ephemeral send after request');
        return response;
    }

    async handle(data) {
        const envelope = requirePlainObject(data, 'e2eeEphemeralRoomEvent.data');
        const event = requirePlainObject(envelope.event, 'e2eeEphemeralRoomEvent.data.event');
        const roomId = requireString(event.roomId, 'ephemeral event.roomId');
        const sessionLease = this._captureSessionLease(roomId);
        const visibleEventType = requireString(event.visibleEventType, 'ephemeral event.visibleEventType');
        const senderUserId = requireString(event.senderUserId, 'ephemeral event.senderUserId');
        const senderDeviceId = requireString(event.senderDeviceId, 'ephemeral event.senderDeviceId');
        const eventEpoch = requireSafeInteger(event.epoch, 'ephemeral event.epoch');
        const { scope, worker } = this._getIdentity();
        if (senderDeviceId === scope.deviceId) {
            return null;
        }
        const mlsGroupManager = this._getMLSGroupManager();
        const cachedState = typeof mlsGroupManager.getCachedRoomConversationMlsState === 'function'
            ? mlsGroupManager.getCachedRoomConversationMlsState(roomId)
            : null;
        const identityAuthority = cachedState?.preparedContext?.identityAuthority || null;
        if (!identityAuthority) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] Dropping ephemeral event without cached room MLS identity authority', {
                roomId,
                visibleEventType
            });
            return null;
        }
        const eventMlsGroupId = requireString(event.mlsGroupId, 'ephemeral event.mlsGroupId');
        if (cachedState?.group?.mlsGroupId !== eventMlsGroupId) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] Dropping ephemeral event for a different room MLS group', {
                roomId,
                visibleEventType
            });
            return null;
        }
        let derived = null;
        try {
            derived = await this._roomEphemeralKey({
                worker,
                deviceId: scope.deviceId,
                serverProfileId: requireString(event.serverProfileId, 'ephemeral event.serverProfileId'),
                roomId,
                mlsGroupId: eventMlsGroupId,
                epoch: eventEpoch,
                identityAuthority
            }, sessionLease);
        } catch (error) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] Dropping ephemeral event without local room MLS state', {
                roomId,
                visibleEventType,
                error: error?.message || String(error)
            });
            return null;
        }
        this._assertSessionLease(sessionLease, 'ephemeral receive after key');
        if (derived.epoch !== eventEpoch) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] Dropping ephemeral event from a different epoch', {
                roomId,
                visibleEventType,
                eventEpoch,
                localEpoch: derived.epoch
            });
            return null;
        }
        const aadBytes = base64UrlDecode(event.authenticatedData, 'ephemeral event.authenticatedData');
        const aad = this._normalizeEphemeralAuthenticatedData(aadBytes, {
            roomId,
            mlsGroupId: eventMlsGroupId,
            epoch: eventEpoch,
            visibleEventType,
            senderUserId,
            senderDeviceId,
            serverProfileId: requireString(event.serverProfileId, 'ephemeral event.serverProfileId')
        });
        const packed = base64UrlDecode(event.ciphertext, 'ephemeral event.ciphertext');
        if (packed.length <= 12) {
            throw new Error('[ConversationCryptoManager] ephemeral event ciphertext is too short');
        }
        // no group sequence, so freshness and single-delivery are ours.
        const ageMs = Date.now() - Date.parse(aad.createdAt);
        if (!Number.isFinite(ageMs) || ageMs > ROOM_EPHEMERAL_MAX_AGE_MS || ageMs < -ROOM_EPHEMERAL_MAX_AGE_MS) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] Dropping ephemeral event outside the freshness window', {
                roomId,
                visibleEventType,
                createdAt: aad.createdAt
            });
            return null;
        }
        if (!this._rememberPacket(roomId, packed.subarray(0, 12))) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] Dropping replayed ephemeral event', {
                roomId,
                visibleEventType,
                senderDeviceId
            });
            return null;
        }
        let plaintext = null;
        try {
            const plaintextBytes = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: packed.subarray(0, 12), additionalData: aadBytes },
                derived.key,
                packed.subarray(12)
            );
            plaintext = parseJson(new TextDecoder().decode(new Uint8Array(plaintextBytes)), 'ephemeral event plaintext');
        } catch (error) {
            this.logger?.client?.debug?.('[ConversationCryptoManager] Dropping undecryptable ephemeral event', {
                roomId,
                visibleEventType,
                error: error?.message || String(error)
            });
            return null;
        }
        this._assertSessionLease(sessionLease, 'ephemeral receive after decrypt');
        requirePlainObject(plaintext, 'decrypted ephemeral event');
        if (requireString(plaintext.version, 'decrypted ephemeral version') !== ROOM_EPHEMERAL_EVENT_VERSION) {
            throw new Error('[ConversationCryptoManager] unsupported ephemeral event version');
        }
        if (requireString(plaintext.visibleEventType, 'decrypted.visibleEventType') !== visibleEventType) {
            throw new Error('[ConversationCryptoManager] ephemeral event visibleEventType does not match encrypted payload');
        }
        if (visibleEventType !== 'typing') {
            throw new Error(`[ConversationCryptoManager] unsupported ephemeral visibleEventType: ${visibleEventType}`);
        }
        const payload = requirePlainObject(plaintext.payload, 'decrypted ephemeral payload');
        const isTyping = payload.isTyping === true;
        await this._publishConversationEvent(
            isTyping ? 'userStartedTyping' : 'userStoppedTyping',
            {
                roomId,
                userId: senderUserId,
                userDisplayName: requireString(payload.userDisplayName, 'ephemeral typing payload.userDisplayName'),
                isTyping
            },
            'push',
            sessionLease
        );
        return { roomId, visibleEventType, isTyping };
    }

      _normalizeEphemeralAuthenticatedData(aadBytes, envelope) {
        const fieldName = 'ephemeral event aad';
        const aad = requirePlainObject(
            parseJson(new TextDecoder().decode(aadBytes), 'ephemeral event.authenticatedData'),
            fieldName
        );
        assertExactObjectFields(aad, ROOM_EPHEMERAL_AAD_FIELDS, fieldName);
        if (canonicalJson(aad, ROOM_EPHEMERAL_AAD_FIELDS) !== new TextDecoder().decode(aadBytes)) {
            throw new Error(`[ConversationCryptoManager] ${fieldName} must be canonical JSON bytes`);
        }
        const normalized = Object.freeze({
            protocol: requireString(aad.protocol, `${fieldName}.protocol`),
            serverProfileId: requireString(aad.serverProfileId, `${fieldName}.serverProfileId`),
            roomId: requireString(aad.roomId, `${fieldName}.roomId`),
            mlsGroupId: requireString(aad.mlsGroupId, `${fieldName}.mlsGroupId`),
            epoch: requireSafeInteger(aad.epoch, `${fieldName}.epoch`),
            visibleEventType: requireString(aad.visibleEventType, `${fieldName}.visibleEventType`),
            senderUserId: requireString(aad.senderUserId, `${fieldName}.senderUserId`),
            senderDeviceId: requireString(aad.senderDeviceId, `${fieldName}.senderDeviceId`),
            createdAt: requireString(aad.createdAt, `${fieldName}.createdAt`)
        });
        if (normalized.protocol !== E2EE_PROTOCOL) {
            throw new Error(`[ConversationCryptoManager] ${fieldName}.protocol is not supported`);
        }
        for (const field of [
            'serverProfileId',
            'roomId',
            'mlsGroupId',
            'epoch',
            'visibleEventType',
            'senderUserId',
            'senderDeviceId'
        ]) {
            if (normalized[field] !== envelope[field]) {
                throw new Error(`[ConversationCryptoManager] ${fieldName}.${field} does not match event`);
            }
        }
        return normalized;
    }

    // false when already seen. Keyed on the iv, which is random per send
    // and authenticated, so no nonce wire field is needed.
    _rememberPacket(roomId, iv) {
        let seen = this._seenPacketIvsByRoomId.get(roomId);
        if (!seen) {
            seen = new Set();
            this._seenPacketIvsByRoomId.set(roomId, seen);
        }
        const packetKey = base64UrlEncode(iv);
        if (seen.has(packetKey)) {
            return false;
        }
        if (seen.size >= ROOM_EPHEMERAL_REPLAY_CACHE_MAX_PER_ROOM) {
            // Bounded FIFO; safe because the freshness window bounds age anyway.
            seen.delete(seen.values().next().value);
        }
        seen.add(packetKey);
        return true;
    }

    _keyCacheKey({ deviceId, serverProfileId, roomId, mlsGroupId, epoch }) {
        return [
            requireString(serverProfileId, 'serverProfileId'),
            requireString(deviceId, 'deviceId'),
            requireString(roomId, 'roomId'),
            requireString(mlsGroupId, 'mlsGroupId'),
            String(requireSafeInteger(epoch, 'epoch'))
        ].join(':');
    }

    async _roomEphemeralKey({ worker, deviceId, serverProfileId, roomId, mlsGroupId, epoch = null, identityAuthority }, sessionLease = this._captureSessionLease(roomId)) {
        const expectedEpoch = Number.isSafeInteger(epoch) ? epoch : null;
        if (expectedEpoch !== null) {
            const cached = this._roomEphemeralKeys.get(this._keyCacheKey({
                deviceId,
                serverProfileId,
                roomId,
                mlsGroupId,
                epoch: expectedEpoch
            }));
            if (cached) {
                return cached;
            }
        }
        const exported = await worker.exportRoomConversationSecret({
            deviceId,
            roomId,
            identityAuthority: requirePlainObject(identityAuthority, 'room ephemeral identityAuthority'),
            mlsGroupId,
            label: ROOM_EPHEMERAL_EXPORT_LABEL,
            context: base64UrlEncode(new TextEncoder().encode(canonicalJson(
                { serverProfileId, roomId, mlsGroupId },
                ['serverProfileId', 'roomId', 'mlsGroupId']
            ))),
            length: 32
        });
        this._assertSessionLease(sessionLease, 'ephemeral key after export');
        const keyBytes = base64UrlDecode(requireString(exported.secret, 'exportSecret.secret'), 'exportSecret.secret');
        if (keyBytes.length !== 32) {
            throw new Error('[ConversationCryptoManager] exported ephemeral key must be 32 bytes');
        }
        const derived = Object.freeze({
            roomId,
            epoch: requireSafeInteger(exported.epoch, 'exportSecret.epoch'),
            key: await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
        });
        this._assertSessionLease(sessionLease, 'ephemeral key after import');
         const cachePrefix = `${serverProfileId}:${deviceId}:${roomId}:${mlsGroupId}:`;
        for (const cacheKey of this._roomEphemeralKeys.keys()) {
            if (!cacheKey.startsWith(cachePrefix)) {
                continue;
            }
            if (Number(cacheKey.slice(cachePrefix.length)) < derived.epoch) {
                this._roomEphemeralKeys.delete(cacheKey);
            }
        }
        this._roomEphemeralKeys.set(this._keyCacheKey({
            deviceId,
            serverProfileId,
            roomId,
            mlsGroupId,
            epoch: derived.epoch
        }), derived);
        return derived;
    }
}

export default EphemeralRoomEvents;

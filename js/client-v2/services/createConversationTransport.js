import { assertEndPendingPrivateRoomInviteRequest, assertPrivateRoomPendingInvitePageRequest, normalizePendingPrivateRoomInviteEndedDTO } from '../../../shared/chatDtoContract.mjs';
import { ROOM_UPLOAD_CHUNK_BYTES } from '../../../shared/roomDtoContract.mjs';
import { encodeRoomUploadChunk, UPLOAD_CHUNK_REFUSAL_CODES } from '../../../shared/roomUploadChunkContract.mjs';
import {
    normalizeChatMessageDeletedDTO,
    normalizeChatMessageDeletedForMeDTO,
    normalizeChatPermissionsResolvedDTO,
    normalizeChatReactionDTO,
    normalizeForumBoardDTO,
    normalizeForumMessageDTO,
    normalizeForumSnapshotDTO,
    normalizeForumThreadDTO,
    normalizeForumThreadHistoryPageDTO,
    normalizeForumThreadSnapshotDTO,
    normalizeForumUnreadDTO,
    normalizeFileUploadCompletedDTO,
    normalizeFileUploadSessionDTO,
    normalizeFileUploadDiscardedDTO,
    assertPendingPrivateRoomInvitePageRequest,
    normalizePollEventDTO,
    normalizePendingPrivateRoomInviteDTO,
    normalizePendingPrivateRoomInvitePageDTO,
    assertPrivateRoomAddCandidatesDTO,
    assertSearchResultsDTO,
    assertRoomPolicyMemberRemovedDTO
} from '../../../shared/chatDtoContract.mjs';
import {
    ROOM_ADMISSION_AUTHORIZATION_FIELDS,
    roomMlsStateAvailable,
    roomMlsStateRefused
} from '../../../shared/e2eeDeliveryContract.mjs';
import {
    assertConfirmPrivateRoomPurgeRequest,
    assertPreparePrivateRoomPurgeRequest,
    assertPrivateRoomPurgePreparedDTO,
    assertPrivateRoomPurgedDTO,
    normalizePrivateRoomAdmissionTargetUserIds,
    normalizePrivateRoomReservationRequest
} from '../../../shared/roomDtoContract.mjs';

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function requireCanonicalId(value, label) {
    if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
        throw new Error(`[ClientV2] ${label} must be a canonical non-empty string`);
    }
    return value;
}

function normalizeText(value) {
    const normalized = String(value ?? '').trim();
    return normalized || null;
}
function createUploadAbortError(reason = 'File upload cancelled') {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    if (!error.name || error.name === 'Error') {
        error.name = 'AbortError';
    }
    return error;
}

function throwIfUploadAborted(signal) {
    if (signal?.aborted) {
        throw createUploadAbortError(signal.reason);
    }
}

function requireCanonicalRoomType(value, label) {
    if (value !== 'voice' && value !== 'text' && value !== 'forum') {
        throw new Error(`[ClientV2] ${label} must be voice, text, or forum`);
    }
    return value;
}

function resolveCanonicalEncryptionMode(roomType) {
    if (roomType === 'text') {
        return 'mls_v2';
    }
    if (roomType === 'forum') {
        return 'plaintext_forum';
    }
    if (roomType === 'voice') {
        return 'media_mls_v1';
    }
    throw new Error(`[ClientV2] roomType ${String(roomType)} has no canonical encryptionMode`);
}

function markDeliveryTrace(trace, fieldName) {
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
        return;
    }
    trace[fieldName] = Date.now();
}

const STORED_ROOM_ADMISSION_AUTHORIZATION_FIELDS = Object.freeze([
    'authorizationId',
    'roomId',
    'targetUserId',
    'targetMembershipGeneration',
    'canonicalHash',
    'status'
]);

const ROOM_ADMISSION_CHALLENGE_FIELDS = Object.freeze([
    'targetUserId',
    'targetMembershipGeneration',
    'authorizationId',
    'authorization',
    'canonicalBytes',
    'canonicalHash',
]);

function requireExactFields(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[ClientV2] ${label} must be an object`);
    }
    const expected = [...fields].sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
        throw new Error(`[ClientV2] ${label} must have exact fields ${expected.join(', ')}`);
    }
    return value;
}

function requirePositiveSafeInteger(value, label) {
    const normalized = Number(value);
    if (!Number.isSafeInteger(normalized) || normalized < 1) {
        throw new Error(`[ClientV2] ${label} must be a positive safe integer`);
    }
    return normalized;
}

function normalizeRoomAdmissionAuthorizationChallenge(challenge, {
    label,
    roomId,
    ownerDeviceId,
    ownerUserId = null,
    expectedMlsGroupId = null,
    expectedTargetUserId,
    expectedAuthorizationId = null
}) {
    requireExactFields(challenge, ROOM_ADMISSION_CHALLENGE_FIELDS, label);
    const targetUserId = requireCanonicalId(challenge.targetUserId, `${label}.targetUserId`);
    const targetMembershipGeneration = requirePositiveSafeInteger(
        challenge.targetMembershipGeneration,
        `${label}.targetMembershipGeneration`
    );
    const authorizationId = requireCanonicalId(challenge.authorizationId, `${label}.authorizationId`);
    const canonicalBytes = requireCanonicalId(challenge.canonicalBytes, `${label}.canonicalBytes`);
    const canonicalHash = requireCanonicalId(challenge.canonicalHash, `${label}.canonicalHash`);
    const authorization = requireExactFields(
        challenge.authorization,
        ROOM_ADMISSION_AUTHORIZATION_FIELDS,
        `${label}.authorization`
    );
    const normalizedAuthorization = Object.freeze({
        protocol: requireCanonicalId(authorization.protocol, `${label}.authorization.protocol`),
        authorizationKind: requireCanonicalId(
            authorization.authorizationKind,
            `${label}.authorization.authorizationKind`
        ),
        authorizationId: requireCanonicalId(
            authorization.authorizationId,
            `${label}.authorization.authorizationId`
        ),
        roomId: requireCanonicalId(authorization.roomId, `${label}.authorization.roomId`),
        mlsGroupId: requireCanonicalId(authorization.mlsGroupId, `${label}.authorization.mlsGroupId`),
        targetUserId: requireCanonicalId(
            authorization.targetUserId,
            `${label}.authorization.targetUserId`
        ),
        targetMembershipGeneration: requirePositiveSafeInteger(
            authorization.targetMembershipGeneration,
            `${label}.authorization.targetMembershipGeneration`
        ),
        authorizingOwnerUserId: requireCanonicalId(
            authorization.authorizingOwnerUserId,
            `${label}.authorization.authorizingOwnerUserId`
        ),
        authorizingOwnerDeviceId: requireCanonicalId(
            authorization.authorizingOwnerDeviceId,
            `${label}.authorization.authorizingOwnerDeviceId`
        ),
        authorizingDevicePublicKey: requireCanonicalId(
            authorization.authorizingDevicePublicKey,
            `${label}.authorization.authorizingDevicePublicKey`
        ),
        authorizingDeviceTrustEpoch: requirePositiveSafeInteger(
            authorization.authorizingDeviceTrustEpoch,
            `${label}.authorization.authorizingDeviceTrustEpoch`
        ),
        authorizingOwnerMembershipGeneration: requirePositiveSafeInteger(
            authorization.authorizingOwnerMembershipGeneration,
            `${label}.authorization.authorizingOwnerMembershipGeneration`
        ),
        authorizingOwnerRoleEpoch: requirePositiveSafeInteger(
            authorization.authorizingOwnerRoleEpoch,
            `${label}.authorization.authorizingOwnerRoleEpoch`
        ),
        authorizedAt: requireCanonicalId(
            authorization.authorizedAt,
            `${label}.authorization.authorizedAt`
        )
    });
    if (
        normalizedAuthorization.protocol !== 'speakeasy-e2ee-v1'
        || normalizedAuthorization.authorizationKind !== 'private_room_admission_v1'
        || targetUserId !== expectedTargetUserId
        || normalizedAuthorization.targetUserId !== targetUserId
        || normalizedAuthorization.targetMembershipGeneration !== targetMembershipGeneration
        || normalizedAuthorization.authorizationId !== authorizationId
        || normalizedAuthorization.roomId !== roomId
        || normalizedAuthorization.authorizingOwnerDeviceId !== ownerDeviceId
        || (expectedMlsGroupId !== null && normalizedAuthorization.mlsGroupId !== expectedMlsGroupId)
        || (expectedAuthorizationId !== null && authorizationId !== expectedAuthorizationId)
        || (ownerUserId !== null && normalizedAuthorization.authorizingOwnerUserId !== ownerUserId)
    ) {
        throw new Error(`[ClientV2] ${label} does not match the locally requested room admission intent`);
    }
    return Object.freeze({
        targetUserId,
        targetMembershipGeneration,
        authorizationId,
        authorization: normalizedAuthorization,
        canonicalBytes,
        canonicalHash,
    });
}

function toSignedRoomAdmissionAuthorizationWire(evidence, label) {
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
        throw new Error(`[ClientV2] ${label} must be an object`);
    }
    const authorization = requireExactFields(
        evidence.authorization,
        ROOM_ADMISSION_AUTHORIZATION_FIELDS,
        `${label}.authorization`
    );
    const signature = requireCanonicalId(evidence.signature, `${label}.signature`);
    const signerCertificateChain = evidence.signerCertificateChain;
    if (
        !Array.isArray(signerCertificateChain)
        || signerCertificateChain.length === 0
        || signerCertificateChain.some((entry) => (
            !entry || typeof entry !== 'object' || Array.isArray(entry)  
        ))
    ) {
        throw new Error(`[ClientV2] ${label}.signerCertificateChain must be a non-empty object array`);
    }
    return Object.freeze({
        authorization,
        signature,
        signerCertificateChain: Object.freeze([...signerCertificateChain])
    });
}

function getResponseData(response) {
    if (response?.data && typeof response.data === 'object' && !Array.isArray(response.data)) {
        return response.data;
    }
    const summary = response && typeof response === 'object'
        ? {
            event: response.event || null,
            keys: Object.keys(response).sort(),
            dataType: Array.isArray(response.data) ? 'array' : typeof response.data
        }
        : {
            responseType: typeof response
        };
    throw new Error(`[ClientV2] Conversation transport response data must be an object: ${JSON.stringify(summary)}`);
}

function assertExactResponseData(data, label, fields) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error(`[ClientV2] ${label} must be an object`);
    }
    const allowed = new Set(fields);
    const unexpected = Object.keys(data).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`[ClientV2] ${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    return data;
}

function requireDto(dto, label) {
    if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
        throw new Error(`[ClientV2] ${label} returned an invalid canonical DTO`);
    }
    return dto;
}

function normalizeStoredRoomAdmissionAuthorization(authorization, label, expectedRoomId) {
    requireExactFields(authorization, STORED_ROOM_ADMISSION_AUTHORIZATION_FIELDS, label);
    const normalized = {
        authorizationId: requireCanonicalId(authorization.authorizationId, `${label}.authorizationId`),
        roomId: requireCanonicalId(authorization.roomId, `${label}.roomId`),
        targetUserId: requireCanonicalId(authorization.targetUserId, `${label}.targetUserId`),
        targetMembershipGeneration: requirePositiveSafeInteger(
            authorization.targetMembershipGeneration,
            `${label}.targetMembershipGeneration`
        ),
        canonicalHash: requireCanonicalId(authorization.canonicalHash, `${label}.canonicalHash`),
        status: requireCanonicalId(authorization.status, `${label}.status`)
    };
    if (normalized.roomId !== expectedRoomId || normalized.status !== 'pending') {
        throw new Error(`[ClientV2] ${label} does not match the pending room-admission store`);
    }
    return normalized;
}

function normalizeError(error) {
    if (!error) {
        return null;
    }
    return {
        name: error.name || 'Error',
        message: error.message || String(error),
        code: error.code || null
    };
}

function createMlsRoomTransportRequiredError(operation, roomId) {
    const normalizedRoomId = normalizeId(roomId);
    const error = new Error(`ENCRYPTED_ROOM_REQUIRES_MLS_ROOM_TRANSPORT: ${operation} requires room conversation MLS transport`);
    error.code = 'ENCRYPTED_ROOM_REQUIRES_MLS_ROOM_TRANSPORT';
    error.roomId = normalizedRoomId;
    return error;
}

export function createConversationTransport(options = {}) {
    if (!options.socketGateway) {
        throw new Error('[ClientV2] createConversationTransport requires socketGateway');
    }
    const socketGateway = options.socketGateway;
    if (!options.conversationCryptoManager || typeof options.conversationCryptoManager !== 'object') {
        throw new Error('[ClientV2] createConversationTransport requires conversationCryptoManager');
    }
    const conversationCryptoManager = options.conversationCryptoManager;
    const browserRuntime = options.browserRuntime;
    if (!browserRuntime || typeof browserRuntime !== 'object' || typeof browserRuntime.fetch !== 'function') {
        throw new Error('[ClientV2] createConversationTransport requires browserRuntime.fetch');
    }
    const scheduleTimeout = options.scheduleTimeout;
    const clearScheduledTimeout = options.clearScheduledTimeout;
    if (typeof scheduleTimeout !== 'function' || typeof clearScheduledTimeout !== 'function') {
        throw new Error('[ClientV2] createConversationTransport requires scheduleTimeout and clearScheduledTimeout');
    }
    const activeUploadOperations = new Set();
    let stopped = false;

    function requireUploadSocketConnected(stage) {
        const state = socketGateway.getState?.();
        if (String(state?.connectionState || '') !== 'connected') {
            throw new Error(`[ClientV2] uploadFile ${stage} requires a connected socket`);
        }
        return Number(state.connectionGeneration);
    }

    function createUploadCancellationPromise(signal) {
        return new Promise((resolve, reject) => {
            if (signal.aborted) {
                reject(createUploadAbortError(signal.reason));
                return;
            }
            signal.addEventListener('abort', () => reject(createUploadAbortError(signal.reason)), { once: true });
        });
    }

    const forumRetrySignal = AbortSignal.abort();

    const diagnostics = {
        source: 'client-v2-conversation-transport',
        ready: true,
        requestCount: 0,
        restRequestCount: 0,
        lastRequest: null,
        lastRestRequest: null,
        lastError: null
    };

    async function request(eventName, payload = {}, options = {}) {
        const normalizedEventName = normalizeText(eventName);
        if (!normalizedEventName) {
            throw new Error('[ClientV2] Conversation transport request requires an event name');
        }

        diagnostics.requestCount += 1;
        diagnostics.lastRequest = {
            eventName: normalizedEventName,
            requestedAt: new Date().toISOString(),
            payloadKeys: Object.keys(payload || {}).sort()
        };
        diagnostics.lastError = null;

        try {
            return await socketGateway.request(normalizedEventName, payload, {
                ...options,
                owner: 'client-v2-conversation-transport'
            });
        } catch (error) {
            diagnostics.lastError = normalizeError(error);
            throw error;
        }
    }

    return Object.freeze({
        async listRoomMembers(roomId) {
            const normalizedRoomId = normalizeId(roomId);
            if (!normalizedRoomId) {
                throw new Error('[ClientV2] listRoomMembers requires roomId');
            }
            const response = await request('listRoomMembers', { roomId: normalizedRoomId });
            const data = getResponseData(response);
            const responseRoomId = normalizeId(data.roomId);
            if (responseRoomId !== normalizedRoomId || !Array.isArray(data.members)) {
                throw new Error('[ClientV2] listRoomMembers returned invalid room member list');
            }
            const members = data.members.map((member) => {
                if (!member || typeof member !== 'object' || Array.isArray(member)) {
                    return null;
                }
                const memberRoomId = normalizeId(member.roomId);
                const userId = normalizeId(member.userId);
                const role = normalizeText(member.role);
                const userDisplayName = normalizeText(member.userDisplayName);
                if (memberRoomId !== normalizedRoomId || !userId || !role || !userDisplayName) {
                    return null;
                }
                return {
                    roomId: memberRoomId,
                    userId,
                    role,
                    userDisplayName
                };
            });
            if (members.some((member) => !member)) {
                throw new Error('[ClientV2] listRoomMembers returned invalid member DTO');
            }
            return {
                roomId: normalizedRoomId,
                members
            };
        },

        async renamePrivateRoom({ roomId, name } = {}) {
            const response = await request('renamePrivateRoom', { roomId, name });
            const data = getResponseData(response);
            if (Object.keys(data).sort().join(',') !== 'name,roomId' || data.roomId !== roomId || data.name !== name.trim()) {
                throw new Error('[ClientV2] renamePrivateRoom returned invalid response');
            }
            return data;
        },

        async grantRoomPolicyMember({ roomId, userId, role } = {}) {
            const normalizedRoomId = normalizeId(roomId);
            const normalizedUserId = normalizeId(userId);
            const normalizedRole = normalizeText(role);
            if (!normalizedRoomId || !normalizedUserId || !normalizedRole) {
                throw new Error('[ClientV2] grantRoomPolicyMember requires roomId, userId, and role');
            }
            const response = await request('grantRoomPolicyMember', {
                roomId: normalizedRoomId,
                userId: normalizedUserId,
                role: normalizedRole
            });
            const data = getResponseData(response);
            const responseRoomId = normalizeId(data.roomId);
            const responseUserId = normalizeId(data.userId);
            const responseRole = normalizeText(data.role);
            const userDisplayName = normalizeText(data.userDisplayName);
            if (responseRoomId !== normalizedRoomId || responseUserId !== normalizedUserId || !responseRole || !userDisplayName) {
                throw new Error('[ClientV2] grantRoomPolicyMember returned invalid member DTO');
            }
            return {
                roomId: responseRoomId,
                userId: responseUserId,
                role: responseRole,
                userDisplayName
            };
        },

        async removeRoomPolicyMember({ roomId, userId } = {}) {
            const normalizedRoomId = normalizeId(roomId);
            const normalizedUserId = normalizeId(userId);
            if (!normalizedRoomId || !normalizedUserId) {
                throw new Error('[ClientV2] removeRoomPolicyMember requires roomId and userId');
            }
            const response = await request('removeRoomPolicyMember', {
                roomId: normalizedRoomId,
                userId: normalizedUserId
            });
            const data = assertRoomPolicyMemberRemovedDTO(getResponseData(response));
            if (data.roomId !== normalizedRoomId || data.userId !== normalizedUserId) {
                throw new Error('[ClientV2] removeRoomPolicyMember returned invalid removal DTO');
            }
            return clone(data);
        },

        async assertConversationAccess({ roomId } = {}) {
            const canonicalRoomId = requireCanonicalId(roomId, 'assertConversationAccess roomId');
            const admission = socketGateway.tryCaptureConnectionLease(socketGateway.getState().connectionGeneration);
            if (admission.outcome === 'unavailable') return admission;
            const connectionLease = admission.value;
            let response;
            try {
                response = await request('assertConversationAccess', {
                    roomId: canonicalRoomId
                }, { connectionLease });
            } catch (error) {
                if (socketGateway.isOwnedConnectionCancellation(error, connectionLease)) {
                    return Object.freeze({ outcome: 'unavailable', reason: 'connection-unavailable' });
                }
                if (error?.code === 'CONVERSATION_ACCESS_DENIED'
                    && socketGateway.isOwnedRequestRejection(error, connectionLease, 'assertConversationAccess')) {
                    return roomMlsStateRefused(error.code);
                }
                throw error;
            }
            const data = assertExactResponseData(
                getResponseData(response),
                'ConversationAccessAssertedDTO',
                ['roomId', 'allowed', 'reason', 'roomType', 'encryptionMode']
            );
            const roomType = requireCanonicalRoomType(data.roomType, 'ConversationAccessAssertedDTO.roomType');
            const encryptionMode = normalizeText(data.encryptionMode);
            if (
                data.roomId !== canonicalRoomId ||
                data.allowed !== true ||
                typeof data.reason !== 'string' ||
                data.reason.length === 0 ||
                data.reason.trim() !== data.reason ||
                encryptionMode !== resolveCanonicalEncryptionMode(roomType)
            ) {
                throw new Error('[ClientV2] assertConversationAccess returned invalid access DTO');
            }
            return roomMlsStateAvailable({
                roomId: data.roomId,
                allowed: true,
                reason: data.reason,
                roomType,
                encryptionMode
            });
        },

        async admitOperation(operation) { return await conversationCryptoManager.admitOperation(operation); },
        async listOutbox(options) { return await conversationCryptoManager.listOutbox(options); },
        async retryOperation(identity) { return await conversationCryptoManager.retryOperation(identity); },
        async discardOperation(identity) { return await conversationCryptoManager.discardOperation(identity); },
        async readUnresolvedMessages({ roomId } = {}) {
            return await conversationCryptoManager.readUnresolvedMessages(requireCanonicalId(roomId, 'roomId'));
        },

        async readLocalUnresolvedMessages({ roomId } = {}) {
            return await conversationCryptoManager.readLocalUnresolvedMessages(requireCanonicalId(roomId, 'roomId'));
        },

        async listLocalHistoryRooms() {
            return await conversationCryptoManager.listLocalHistoryRooms();
        },

        async loadLocalHistoryPage(request) {
            if (!request || Object.keys(request).sort().join(',') !== 'anchorSequence,limit,roomId'
                || !Number.isSafeInteger(request.anchorSequence) || request.anchorSequence < 1
                || !Number.isSafeInteger(request.limit) || request.limit < 1) {
                throw new Error('[ClientV2] Local history page requires roomId, limit and anchorSequence');
            }
            return await conversationCryptoManager.loadLocalHistoryPage({
                roomId: requireCanonicalId(request.roomId, 'roomId'), limit: request.limit, anchorSequence: request.anchorSequence
            });
        },

        async retryRetainedRoomMailbox({ roomId }) {
            return await conversationCryptoManager.retryRetainedRoomMailbox(requireCanonicalId(roomId, 'roomId'));
        },

        async loadLocalSnapshot({ roomId, limit = 50 } = {}) {
            return await conversationCryptoManager.loadLocalSnapshot(requireCanonicalId(roomId, 'roomId'), limit);
        },

        async loadSnapshot({ roomId, limit = 50, preferCachedRoomContext = false } = {}) {
            return await conversationCryptoManager.loadSnapshot(roomId, limit, {
                preferCachedRoomContext: preferCachedRoomContext === true
            });
        },

        async replayDeliveredEvents({ roomId, reason = 'client-v2-recovery', publish = true, signal = null } = {}) {
            return await conversationCryptoManager.replayDeliveredRoomEvents(roomId, {
                reason,
                publish: publish !== false,
                signal
            });
        },

        async loadHistoryPage({ roomId, limit = 50, anchorSequence = null, preferCachedRoomContext = false } = {}) {
            const normalizedAnchorSequence = Number(anchorSequence);
            if (!Number.isSafeInteger(normalizedAnchorSequence) || normalizedAnchorSequence <= 0) {
                throw new Error('[ClientV2] encryptedRoomConversationHistoryPage requires anchorSequence');
            }
            return await conversationCryptoManager.loadHistoryPage(roomId, limit, normalizedAnchorSequence, {
                pageDirection: 'before',
                preferCachedRoomContext: preferCachedRoomContext === true
            });
        },

        async setTyping({ roomId, isTyping } = {}) {
            return await conversationCryptoManager.setTypingState(roomId, isTyping === true);
        },

        async sendMessage({ roomId, message, metadata = {}, clientEventId, deliveryTrace = null } = {}) {
            markDeliveryTrace(deliveryTrace, 'transportSendStartedAtMs');
            markDeliveryTrace(deliveryTrace, 'cryptoSendStartedAtMs');
            try {
                return await conversationCryptoManager.sendMessage(roomId, message, metadata, clientEventId, deliveryTrace);
            } finally {
                markDeliveryTrace(deliveryTrace, 'cryptoSendFinishedAtMs');
                markDeliveryTrace(deliveryTrace, 'transportSendFinishedAtMs');
            }
        },

        async editMessage({ messageId, message, metadata = {} } = {}) {
            return await conversationCryptoManager.editMessage(messageId, message, metadata);
        },

        async deleteMessage({ messageId, metadata = {} } = {}) {
            return await conversationCryptoManager.deleteMessage(messageId, metadata);
        },

        async hideMessageForMe({ roomId, messageId } = {}) {
            return await conversationCryptoManager.hideMessageForMe(requireCanonicalId(messageId, 'messageId'), { roomId: requireCanonicalId(roomId, 'roomId') });
        },

        async deleteMessageForMe({ roomId, messageId } = {}, authority = {}) {
            const normalizedRoomId = normalizeId(roomId);
            const normalizedMessageId = normalizeId(messageId);
            if (!normalizedRoomId || !normalizedMessageId) {
                throw new Error('[ClientV2] deleteMessageForMe requires roomId and messageId');
            }
            const response = await request('deleteMessageForMe', {
                roomId: normalizedRoomId,
                messageId: normalizedMessageId
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeChatMessageDeletedForMeDTO(getResponseData(response)), 'deleteMessageForMe') });
        },

        async getChatPermissions({ roomId } = {}) {
            const normalizedRoomId = normalizeId(roomId);
            if (!normalizedRoomId) {
                throw new Error('[ClientV2] getChatPermissions requires roomId');
            }
            const response = await request('getChatPermissions', {
                roomId: normalizedRoomId
            });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeChatPermissionsResolvedDTO(getResponseData(response)), 'getChatPermissions') });
        },

        async addReaction({ messageId, reaction, metadata = {}, deliveryTrace = null } = {}) {
            markDeliveryTrace(deliveryTrace, 'transportSendStartedAtMs');
            markDeliveryTrace(deliveryTrace, 'cryptoSendStartedAtMs');
            try {
                return await conversationCryptoManager.addReaction(messageId, reaction, metadata, deliveryTrace);
            } finally {
                markDeliveryTrace(deliveryTrace, 'cryptoSendFinishedAtMs');
                markDeliveryTrace(deliveryTrace, 'transportSendFinishedAtMs');
            }
        },

        async removeReaction({ messageId, reaction, metadata = {} } = {}) {
            return await conversationCryptoManager.removeReaction(messageId, reaction, metadata);
        },

        async markAsRead({ roomId, lastReadMessageId } = {}) {
            const normalizedLastReadMessageId = normalizeId(lastReadMessageId);
            if (!normalizedLastReadMessageId) {
                throw new Error('[ClientV2] markConversationRead requires lastReadMessageId');
            }
            return await conversationCryptoManager.markAsRead(roomId, normalizedLastReadMessageId);
        },

        async getUnreadCounts({ roomIds, signal = null } = {}) {
            if (Array.isArray(roomIds) && roomIds.length === 0) {
                return Object.freeze({ event: 'e2eeEncryptedRoomUnreadCounts', dto: {} });
            }
            return Object.freeze({ event: 'e2eeEncryptedRoomUnreadCounts', dto: await conversationCryptoManager.getUnreadCounts(roomIds, { signal }) });
        },

        async createPoll({ roomId, question, options = [], multiChoice = false, anonymous = false, hiddenResults = false, timeLimitHours = 24 } = {}) {
            if (anonymous === true || hiddenResults === true) {
                // Encrypted chat polls are non-anonymous with visible
                // results: fail loudly rather than silently dropping the flags.
                throw new Error('[ClientV2] encrypted chat polls are non-anonymous with visible results');
            }
            return await conversationCryptoManager.createPoll(roomId, {
                question,
                options,
                multiChoice: multiChoice === true,
                timeLimitHours
            });
        },

        async votePoll(options = {}, authority = {}) {
            if (options.kind === 'forum') {
                const messageId = normalizeId(options.messageId);
                const roomId = normalizeId(options.roomId);
                const optionIndex = Number(options.optionIndex);
                if (!messageId || !roomId || !Number.isInteger(optionIndex)) {
                    throw new Error('[ClientV2] forum poll vote requires roomId, messageId, and integer optionIndex');
                }
                const response = await request('votePoll', {
                    roomId,
                    messageId,
                    optionIndex
                }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
                return Object.freeze({ event: response.event, dto: requireDto(normalizePollEventDTO(getResponseData(response)), 'votePoll') });
            }
            const messageId = normalizeId(options.messageId);
            const roomId = normalizeId(options.roomId);
            const optionIndex = Number(options.optionIndex);
            if (!messageId || !roomId || !Number.isInteger(optionIndex)) {
                throw new Error('[ClientV2] poll vote requires roomId, messageId, and integer optionIndex');
            }
            const result = await conversationCryptoManager.votePoll(messageId, optionIndex, { roomId });
            if (result.outcome === 'refused') return result;
            if (result.status === 'indeterminate' || result.status === 'queued') return result;
            return { status: 'committed', value: requireDto(normalizePollEventDTO(result.value), 'votePoll') };
        },

        async getPollResults(options = {}, authority = {}) {
            if (options.kind !== 'forum') {
                throw createMlsRoomTransportRequiredError('getPollResults', options.roomId);
            }
            const messageId = normalizeId(options.messageId);
            const roomId = normalizeId(options.roomId);
            if (!messageId || !roomId) {
                throw new Error('[ClientV2] forum poll results require roomId and messageId');
            }
            const response = await request('getPollResults', {
                roomId,
                messageId
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizePollEventDTO(getResponseData(response)), 'getPollResults') });
        },

        async searchUsers(query, limit = 10) {
            const response = await request('searchUsers', { query, limit });
            return assertSearchResultsDTO(getResponseData(response)).users;
        },

        async searchPrivateRoomAddCandidates({ roomId, query, limit = 10 } = {}) {
            const normalizedRoomId = normalizeId(roomId);
            const normalizedQuery = String(query || '').trim();
            if (!normalizedRoomId || !normalizedQuery) {
                throw new Error('[ClientV2] searchPrivateRoomAddCandidates requires roomId and query');
            }
            const response = await request('searchPrivateRoomAddCandidates', {
                roomId: normalizedRoomId,
                query: normalizedQuery,
                limit: Math.max(1, Math.min(50, Number(limit || 10) || 10))
            });
            const data = assertPrivateRoomAddCandidatesDTO(getResponseData(response));
            if (data.roomId !== normalizedRoomId) {
                throw new Error('[ClientV2] searchPrivateRoomAddCandidates returned an invalid DTO');
            }
            return data.candidates;
        },

        async endPendingPrivateRoomInvite(payload) {
            const response = await request('endPendingPrivateRoomInvite', assertEndPendingPrivateRoomInviteRequest(payload));
            return normalizePendingPrivateRoomInviteEndedDTO(getResponseData(response));
        },
        async listPrivateRoomPendingInvites(payload) {
            const response = await request('listPrivateRoomPendingInvites', assertPrivateRoomPendingInvitePageRequest(payload));
            return normalizePendingPrivateRoomInvitePageDTO(getResponseData(response));
        },

        async listPendingPrivateRoomInvites(pageRequest) {
            const requestData = assertPendingPrivateRoomInvitePageRequest(
                pageRequest,
                '[ClientV2] listPendingPrivateRoomInvites request'
            );
            const response = await request('listPendingPrivateRoomInvites', requestData);
            return normalizePendingPrivateRoomInvitePageDTO(
                getResponseData(response),
                '[ClientV2] listPendingPrivateRoomInvites response'
            );
        },

        async getOnlineUsers({ onlineOnly = false, limit = 50, offset = 0 } = {}) {
            const response = await request('getOnlineUsers', {
                onlineOnly: onlineOnly === true,
                limit: Math.max(1, Math.min(200, Number(limit || 50) || 50)),
                offset: Math.max(0, Number(offset || 0) || 0)
            });
            const users = getResponseData(response).users;
            return Array.isArray(users) ? users : [];
        },

        async uploadFile({
            roomId,
            messageId,
            operationId = null,
            kind,
            filename,
            mimeType,
            size,
            file,
            timeoutMs = null,
            signal = null,
            onCommitStart = null,
            emitPlaintext = null
        } = {}) {
            if (stopped) {
                throw new Error('[ClientV2] uploadFile cannot start after transport stop');
            }
            if (!file || typeof file.arrayBuffer !== 'function') {
                throw new Error('[ClientV2] uploadFile requires a File or Blob with arrayBuffer()');
            }
            const actualSize = Number(file.size);
            const declaredSize = Number(size);
            if (
                !Number.isSafeInteger(actualSize)
                || actualSize <= 0
                || !Number.isSafeInteger(declaredSize)
                || declaredSize !== actualSize
            ) {
                throw new Error('[ClientV2] uploadFile size must exactly match the File or Blob');
            }
            if (normalizeText(kind) !== 'forum') {
                return await conversationCryptoManager.uploadFileAttachment({ roomId, messageId, filename, mimeType, size: actualSize, file, signal, onCommitStart });
            }
            if (typeof emitPlaintext !== 'function') {
                throw new Error('[ClientV2] uploadFile forum requires emitPlaintext');
            }
            const operationTimeoutMs = timeoutMs === null
                ? 60000
                : Number(timeoutMs);
            if (!Number.isSafeInteger(operationTimeoutMs) || operationTimeoutMs < 1) {
                throw new Error('[ClientV2] uploadFile timeoutMs must be a positive safe integer');
            }
            const connectionLease = socketGateway.captureConnectionLease(requireUploadSocketConnected('start'));
            const assertCurrentConnection = (stage) => socketGateway.assertConnectionLease(
                connectionLease, `ConversationTransport.uploadFile ${stage}`
            );
            const linkedAbortController = new AbortController();
            let cancellation = null;
            const abortUpload = (reason) => {
                if (linkedAbortController.signal.aborted) return;
                cancellation = createUploadAbortError(reason);
                linkedAbortController.abort(cancellation);
            };
            const forwardAbort = () => abortUpload(signal.reason);
            if (signal?.aborted) forwardAbort();
            else signal?.addEventListener?.('abort', forwardAbort, { once: true });
            const uploadSignal = linkedAbortController.signal;
            const isUploadCancellation = (error) => error === cancellation
                || socketGateway.isOwnedConnectionCancellation(error?.cause ?? error, connectionLease);
            let forumUploadId = null;
            let forumFinalized = false;
            let forumDiscardPromise = null;
            const discardForumOnce = async () => {
                if (!forumUploadId || forumFinalized) {
                    return;
                }
                if (!forumDiscardPromise) {
                    const uploadId = forumUploadId;
                    forumDiscardPromise = (async () => {
                        let response;
                        try {
                            response = await request('discardForumFileAttachmentUpload', { uploadId }, {
                                timeoutMs: Math.min(operationTimeoutMs, 5000), connectionLease
                            });
                        } catch (error) {
                            if (socketGateway.isOwnedConnectionCancellation(error, connectionLease)) return;
                            throw error;
                        }
                        const discarded = normalizeFileUploadDiscardedDTO(getResponseData(response));
                        if (
                            !discarded
                            || discarded.uploadId !== uploadId
                        ) {
                            throw new Error('[ClientV2] discardForumFileAttachmentUpload returned an invalid FileUploadDiscardedDTO');
                        }
                    })();
                }
                await forumDiscardPromise;
            };
            let unsubscribe = null;
            if (typeof socketGateway.subscribe === 'function') {
                unsubscribe = socketGateway.subscribe((gatewayState) => {
                    if (
                        String(gatewayState?.connectionState || '') !== 'connected'
                        && !uploadSignal.aborted
                    ) {
                        abortUpload(
                            `[ClientV2] uploadFile ${String(filename || '')} failed: socket connection lost mid-upload`
                        );
                    }
                });
            }
            let deadlineTimer = null;
            const refreshUploadDeadline = () => {
                clearScheduledTimeout(deadlineTimer);
                deadlineTimer = scheduleTimeout(() => { abortUpload(`[ClientV2] uploadFile ${filename} stopped making progress`); }, operationTimeoutMs);
            };
            refreshUploadDeadline();
            const emitWhileCurrent = emit => emitPlaintext(() => {
                throwIfUploadAborted(uploadSignal);
                assertCurrentConnection('forum plaintext emission');
                return emit();
            });
            const performUpload = async () => {
                throwIfUploadAborted(uploadSignal);
                assertCurrentConnection('prepare');
                const initResponse = await emitWhileCurrent(() => request('uploadForumFileAttachment', {
                    roomId,
                    messageId,
                    filename,
                    mimeType,
                    size: actualSize
                }, {
                    timeoutMs: operationTimeoutMs,
                    signal: uploadSignal,
                    connectionLease,
                    rateLimitRetrySignal: forumRetrySignal
                }));
                if (initResponse?.outcome === 'refused') return initResponse;
                assertCurrentConnection('forum init completion');
                throwIfUploadAborted(uploadSignal);
                const uploadSession = normalizeFileUploadSessionDTO(getResponseData(initResponse));
                if (
                    !uploadSession
                    || !normalizeId(uploadSession.uploadId)
                    || uploadSession.filename !== filename
                    || uploadSession.mimeType !== mimeType
                    || Number(uploadSession.size) !== actualSize
                ) {
                    throw new Error('[ClientV2] uploadForumFileAttachment returned an invalid FileUploadSessionDTO');
                }
                forumUploadId = uploadSession.uploadId;
                onCommitStart?.();
                let pendingChunk = null;
                const unsubscribeChunks = socketGateway.subscribeInboundEvents(envelope => {
                    if (envelope.data?.uploadId !== uploadSession.uploadId) return;
                    if (envelope.event !== 'fileUploadChunkStored' && envelope.event !== 'fileUploadChunkRefused') return;
                    if (!pendingChunk) throw new Error('Forum upload acknowledgement has no pending chunk');
                    if (envelope.event === 'fileUploadChunkRefused') {
                        pendingChunk.reject(Object.assign(new Error(envelope.data.message), { code: envelope.data.code }));
                    } else if (envelope.data.chunkIndex !== pendingChunk.index) {
                        pendingChunk.reject(Object.assign(new Error('Forum upload acknowledgement does not match its chunk'), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk }));
                    } else pendingChunk.resolve();
                }, { owner: 'client-v2-conversation-transport-upload', failureMode: 'blocking' });
                try {
                    refreshUploadDeadline();
                    for (let index = 0; index * ROOM_UPLOAD_CHUNK_BYTES < actualSize; index++) {
                        throwIfUploadAborted(uploadSignal);
                        assertCurrentConnection('forum chunk read');
                        const bytes = new Uint8Array(await file.slice(index * ROOM_UPLOAD_CHUNK_BYTES, (index + 1) * ROOM_UPLOAD_CHUNK_BYTES).arrayBuffer());
                        throwIfUploadAborted(uploadSignal);
                        const acknowledged = new Promise((resolve, reject) => { pendingChunk = { index, resolve, reject }; });
                        acknowledged.catch(() => {});
                        const cancelChunk = () => pendingChunk?.reject(createUploadAbortError(uploadSignal.reason));
                        uploadSignal.addEventListener('abort', cancelChunk, { once: true });
                        try {
                            const frame = encodeRoomUploadChunk({ kind: 'forum', uploadId: uploadSession.uploadId, chunkIndex: index, bytes });
                            const chunkResult = await emitWhileCurrent(() => socketGateway.sendBinary(frame.buffer, { owner: 'client-v2-conversation-transport', uploadId: uploadSession.uploadId,
                                byteLength: frame.byteLength, signal: uploadSignal, connectionLease }));
                            if (chunkResult?.outcome === 'refused') return chunkResult;
                            await acknowledged;
                            assertCurrentConnection('forum chunk stored');
                            refreshUploadDeadline();
                        } finally {
                            pendingChunk.reject(createUploadAbortError('Upload chunk retired'));
                            pendingChunk = null;
                            uploadSignal.removeEventListener('abort', cancelChunk);
                        }
                    }
                } finally { unsubscribeChunks(); }
                assertCurrentConnection('forum binary completion');
                throwIfUploadAborted(uploadSignal);
                const finalizeResponse = await emitWhileCurrent(() => request('finalizeForumFileAttachmentUpload', {
                    uploadId: uploadSession.uploadId
                }, {
                    timeoutMs: operationTimeoutMs,
                    signal: uploadSignal,
                    connectionLease,
                    rateLimitRetrySignal: forumRetrySignal
                }));
                if (finalizeResponse?.outcome === 'refused') return finalizeResponse;
                forumFinalized = true;
                assertCurrentConnection('forum finalize completion');
                const completedData = getResponseData(finalizeResponse);
                const completed = normalizeFileUploadCompletedDTO(completedData);
                if (
                    !completed
                    || completed.success !== true
                    || !completed.file?.id
                    || normalizeId(completed.uploadId) !== uploadSession.uploadId
                ) {
                    throw new Error('[ClientV2] finalizeForumFileAttachmentUpload returned an invalid FileUploadCompletedDTO');
                }
                return Object.freeze({ event: finalizeResponse.event, dto: completed });
            };
            const uploadPromise = performUpload();
            const operation = {
                abortController: linkedAbortController,
                settled: uploadPromise,
                cleanup: async (reason) => {
                    abortUpload(reason);
                    const error = await uploadPromise.then(() => null, (failure) => failure);
                    const failures = error && !isUploadCancellation(error) ? [error] : [];
                    try { await discardForumOnce(); } catch (failure) { failures.push(failure); }
                    if (failures.length) throw new AggregateError(failures, '[ClientV2] Upload retirement failed');
                }
            };
            activeUploadOperations.add(operation);
            try {
                const result = await Promise.race([
                    uploadPromise,
                    createUploadCancellationPromise(uploadSignal)
                ]);
                if (result?.outcome === 'refused') await discardForumOnce();
                return result;
            } catch (error) {
                linkedAbortController.abort(createUploadAbortError(error));
                await uploadPromise.catch(() => {});
                try {
                    await discardForumOnce();
                } catch (cleanupError) {
                    throw new AggregateError([error, cleanupError], `${error.message}; forum upload discard failed`);
                }
                throw error;
            } finally {
                clearScheduledTimeout(deadlineTimer);
                unsubscribe?.();
                signal?.removeEventListener?.('abort', forwardAbort);
                activeUploadOperations.delete(operation);
            }
        },

        async listMessageAttachments({ messageId, kind = null, roomId } = {}) {
            void messageId;
            void kind;
            throw createMlsRoomTransportRequiredError('getMessageAttachments', roomId);
        },

        async deleteFileAttachment({ fileId, metadata = {} } = {}) {
            return await conversationCryptoManager.deleteAttachment(fileId, metadata);
        },

        async requestLinkPreview({ messageId, url, roomId, kind = null } = {}) {
            void messageId;
            void url;
            void kind;
            throw createMlsRoomTransportRequiredError('requestLinkPreview', roomId);
        },

        async getForumSnapshot({ roomId } = {}, authority = {}) {
            const response = await request('getForumSnapshot', { roomId }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeForumSnapshotDTO(getResponseData(response)), 'getForumSnapshot') });
        },

        async createForumBoard({ roomId, name, description = null, sortOrder = null } = {}, authority = {}) {
            const response = await request('createForumBoard', {
                roomId,
                name,
                description,
                sortOrder
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeForumBoardDTO(getResponseData(response)), 'createForumBoard') });
        },

        async updateForumBoard({ boardId, name, description = undefined, sortOrder = undefined } = {}, authority = {}) {
            const response = await request('updateForumBoard', {
                boardId,
                name,
                description,
                sortOrder
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeForumBoardDTO(getResponseData(response)), 'updateForumBoard') });
        },

        async deleteForumBoard({ boardId } = {}, authority = {}) {
            const response = await request('deleteForumBoard', { boardId }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: getResponseData(response) });
        },

        async createForumThread({ boardId, title, message, metadata = {} } = {}, authority = {}) {
            const response = await request('createForumThread', {
                boardId,
                title,
                message,
                metadata
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            const data = getResponseData(response);
            const thread = normalizeForumThreadDTO(data.thread);
            const rootMessage = normalizeForumMessageDTO(data.rootMessage);
            if (!thread || !rootMessage?.threadId) {
                throw new Error('[ClientV2] createForumThread returned an invalid ForumThreadCreatedDTO');
            }
            return Object.freeze({ event: response.event, dto: { thread, rootMessage } });
        },

        async updateForumThread({ threadId, title = undefined, pinned = undefined, locked = undefined } = {}, authority = {}) {
            const response = await request('updateForumThread', {
                threadId,
                title,
                pinned,
                locked
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeForumThreadDTO(getResponseData(response)), 'updateForumThread') });
        },

        async deleteForumThread({ threadId } = {}, authority = {}) {
            const response = await request('deleteForumThread', { threadId }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: getResponseData(response) });
        },

        async deleteForumMessage({ roomId, messageId } = {}, authority = {}) {
            const response = await request('deleteForumReply', { roomId, messageId }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeChatMessageDeletedDTO(getResponseData(response)), 'deleteForumMessage') });
        },

        async getForumThreadSnapshot({ threadId, limit = 50 } = {}, authority = {}) {
            const response = await request('getForumThreadSnapshot', {
                threadId,
                limit
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeForumThreadSnapshotDTO(getResponseData(response)), 'getForumThreadSnapshot') });
        },

        async loadForumThreadHistory({ threadId, page, limit = 50 } = {}, authority = {}) {
            const response = await request('getForumThreadHistoryPage', {
                threadId,
                page,
                limit
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeForumThreadHistoryPageDTO(getResponseData(response)), 'getForumThreadHistoryPage') });
        },

        async createForumReply({ threadId, message, metadata = {}, replyToId = null } = {}, authority = {}) {
            const response = await request('createForumReply', {
                threadId,
                message,
                metadata,
                replyToId
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            const data = getResponseData(response);
            const thread = normalizeForumThreadDTO(data.thread);
            const forumMessage = normalizeForumMessageDTO(data.message);
            if (!thread || !forumMessage?.threadId) {
                throw new Error('[ClientV2] createForumReply returned an invalid ForumReplyCreatedDTO');
            }
            return Object.freeze({ event: response.event, dto: { thread, message: forumMessage } });
        },

        async createForumPollReply({ threadId, question, options = [], multiChoice = false, anonymous = false, hiddenResults = false, timeLimitHours = 24 } = {}, authority = {}) {
            const response = await request('createForumPollReply', {
                threadId,
                question,
                options,
                multiChoice: multiChoice === true,
                anonymous: anonymous === true,
                hiddenResults: hiddenResults === true,
                timeLimitHours
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            const data = getResponseData(response);
            const thread = normalizeForumThreadDTO(data.thread);
            const message = normalizeForumMessageDTO(data.message);
            if (!thread || !message?.threadId) {
                throw new Error('[ClientV2] createForumPollReply returned an invalid ForumReplyCreatedDTO');
            }
            return Object.freeze({ event: response.event, dto: { thread, message } });
        },

        async markForumThreadRead({ threadId, lastReadMessageId } = {}, authority = {}) {
            const response = await request('markForumThreadRead', {
                threadId,
                lastReadMessageId
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(getResponseData(response), 'markForumThreadRead') });
        },

        async getForumUnreadCounts({ roomId } = {}, authority = {}) {
            const response = await request('getForumUnreadCounts', { roomId }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeForumUnreadDTO(getResponseData(response)), 'getForumUnreadCounts') });
        },

        async addForumReaction({ roomId, messageId, reaction } = {}, authority = {}) {
            const response = await request('addForumReaction', {
                roomId,
                messageId,
                reaction
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeChatReactionDTO(getResponseData(response)), 'addForumReaction') });
        },

        async removeForumReaction({ roomId, messageId, reaction } = {}, authority = {}) {
            const response = await request('removeForumReaction', {
                roomId,
                messageId,
                reaction
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            return Object.freeze({ event: response.event, dto: requireDto(normalizeChatReactionDTO(getResponseData(response)), 'removeForumReaction') });
        },

        async createForumRoom({ name, maxFileSize = null } = {}, authority = {}) {
            const normalizedMaxFileSize = maxFileSize == null ? null : Number(maxFileSize);
            if (maxFileSize != null && (!Number.isSafeInteger(normalizedMaxFileSize) || normalizedMaxFileSize <= 0)) {
                throw new Error('[ClientV2] createForumRoom maxFileSize must be a positive integer');
            }
            const options = {};
            if (normalizedMaxFileSize != null) {
                options.maxFileSize = normalizedMaxFileSize;
            }
            const response = await request('adminCreateRoom', {
                roomName: name,
                roomType: 'forum',
                options
            }, { connectionLease: authority.connectionLease, rateLimitRetrySignal: forumRetrySignal });
            const data = getResponseData(response);
            if (
                !data?.roomId ||
                !data?.name ||
                data.roomType !== 'forum' ||
                !Number.isSafeInteger(Number(data.maxFileSize)) ||
                Number(data.maxFileSize) <= 0 ||
                Object.prototype.hasOwnProperty.call(data, 'id') ||
                !Array.isArray(data.peers)
            ) {
                throw new Error('[ClientV2] adminCreateRoom returned an invalid forum room DTO');
            }
            return Object.freeze({ event: response.event, dto: data });
        },

        async reservePrivateConversation(reservationRequest) {
            const payload = normalizePrivateRoomReservationRequest(
                reservationRequest,
                '[ClientV2] reservePrivateConversation request'
            );
            const normalizedMembers = payload.memberUserIds;
            const response = await request('reservePrivateConversation', payload);
            const data = requireExactFields(
                getResponseData(response),
                [
                    'roomId',
                    'mlsGroupId',
                    'reserveOperationId',
                    'privateRoomKind',
                    'roomName',
                    'ownerAuthorizationId',
                    'invitees'
                ],
                'reservePrivateConversation response'
            );
            const roomId = requireCanonicalId(data.roomId, 'reservePrivateConversation response.roomId');
            const mlsGroupId = requireCanonicalId(
                data.mlsGroupId,
                'reservePrivateConversation response.mlsGroupId'
            );
            const reserveOperationId = requireCanonicalId(
                data.reserveOperationId,
                'reservePrivateConversation response.reserveOperationId'
            );
            const privateRoomKind = requireCanonicalId(
                data.privateRoomKind,
                'reservePrivateConversation response.privateRoomKind'
            );
            const roomName = requireCanonicalId(data.roomName, 'reservePrivateConversation response.roomName');
            const ownerAuthorizationId = requireCanonicalId(
                data.ownerAuthorizationId,
                'reservePrivateConversation response.ownerAuthorizationId'
            );
            if (
                (privateRoomKind !== 'direct' && privateRoomKind !== 'private_group')
                || !Array.isArray(data.invitees)
                || data.invitees.length !== normalizedMembers.length
            ) {
                throw new Error('[ClientV2] reservePrivateConversation returned an invalid reserve DTO');
            }
            const expectedTargets = new Set(normalizedMembers);
            const seenTargets = new Set();
            const seenAuthorizationIds = new Set([ownerAuthorizationId]);
            const invitees = data.invitees.map((invitee, index) => {
                requireExactFields(
                    invitee,
                    ['userId', 'authorizationId'],
                    `reservePrivateConversation response.invitees[${index}]`
                );
                const userId = requireCanonicalId(
                    invitee.userId,
                    `reservePrivateConversation response.invitees[${index}].userId`
                );
                const authorizationId = requireCanonicalId(
                    invitee.authorizationId,
                    `reservePrivateConversation response.invitees[${index}].authorizationId`
                );
                if (
                    !expectedTargets.has(userId)
                    || seenTargets.has(userId)
                    || seenAuthorizationIds.has(authorizationId)
                ) {
                    throw new Error('[ClientV2] reservePrivateConversation response does not match local invitee intent');
                }
                seenTargets.add(userId);
                seenAuthorizationIds.add(authorizationId);
                return Object.freeze({ userId, authorizationId });
            });
            return Object.freeze({
                roomId,
                mlsGroupId,
                reserveOperationId,
                privateRoomKind,
                roomName,
                ownerAuthorizationId,
                invitees: Object.freeze(invitees)
            });
        },
        async createReservedRoomAdmissionAuthorizationChallenges(payload = {}) {
            const roomId = normalizeId(payload.roomId);
            const reserveOperationId = normalizeId(payload.reserveOperationId);
            const ownerUserId = normalizeId(payload.ownerUserId);
            const ownerDeviceId = normalizeId(payload.ownerDeviceId);
            const expectedMlsGroupId = normalizeId(payload.expectedMlsGroupId);
            const expectedReservations = Array.isArray(payload.expectedReservations)
                ? payload.expectedReservations.map((reservation, index) => Object.freeze({
                    userId: requireCanonicalId(
                        reservation?.userId,
                        `createReservedRoomAdmissionAuthorizationChallenges.expectedReservations[${index}].userId`
                    ),
                    authorizationId: requireCanonicalId(
                        reservation?.authorizationId,
                        `createReservedRoomAdmissionAuthorizationChallenges.expectedReservations[${index}].authorizationId`
                    )
                }))
                : [];
            const expectedUserIds = new Set(expectedReservations.map((reservation) => reservation.userId));
            const expectedAuthorizationIds = new Set(
                expectedReservations.map((reservation) => reservation.authorizationId)
            );
            if (
                !roomId
                || !reserveOperationId
                || !ownerUserId
                || !ownerDeviceId
                || !expectedMlsGroupId
                || expectedReservations.length === 0
                || expectedUserIds.size !== expectedReservations.length
                || expectedAuthorizationIds.size !== expectedReservations.length
            ) {
                throw new Error('[ClientV2] createReservedRoomAdmissionAuthorizationChallenges requires unique local reservation intent');
            }
            const response = await request('createReservedRoomAdmissionAuthorizationChallenges', {
                roomId,
                reserveOperationId,
                ownerDeviceId
            });
            const data = requireExactFields(
                getResponseData(response),
                ['roomId', 'reserveOperationId', 'mlsGroupId', 'challenges'],
                'createReservedRoomAdmissionAuthorizationChallenges response'
            );
            if (
                data.roomId !== roomId
                || data.reserveOperationId !== reserveOperationId
                || data.mlsGroupId !== expectedMlsGroupId
                || !Array.isArray(data.challenges)
                || data.challenges.length !== expectedReservations.length
            ) {
                throw new Error('[ClientV2] createReservedRoomAdmissionAuthorizationChallenges returned an invalid DTO');
            }
            const reservationByUserId = new Map(
                expectedReservations.map((reservation) => [reservation.userId, reservation])
            );
            const seenTargets = new Set();
            const seenAuthorizationIds = new Set();
            const challenges = data.challenges.map((challenge, index) => {
                const targetUserId = requireCanonicalId(
                    challenge?.targetUserId,
                    `createReservedRoomAdmissionAuthorizationChallenges.challenges[${index}].targetUserId`
                );
                const reservation = reservationByUserId.get(targetUserId);
                if (!reservation || seenTargets.has(targetUserId)) {
                    throw new Error('[ClientV2] reserved admission challenge targets do not equal local reservation intent');
                }
                const normalized = normalizeRoomAdmissionAuthorizationChallenge(challenge, {
                    label: `createReservedRoomAdmissionAuthorizationChallenges.challenges[${index}]`,
                    roomId,
                    ownerDeviceId,
                    ownerUserId,
                    expectedMlsGroupId,
                    expectedTargetUserId: targetUserId,
                    expectedAuthorizationId: reservation.authorizationId
                });
                if (seenAuthorizationIds.has(normalized.authorizationId)) {
                    throw new Error('[ClientV2] reserved admission challenge authorizationId values must be unique');
                }
                seenTargets.add(targetUserId);
                seenAuthorizationIds.add(normalized.authorizationId);
                return normalized;
            });
            if (
                seenTargets.size !== expectedUserIds.size
                || seenAuthorizationIds.size !== expectedAuthorizationIds.size
            ) {
                throw new Error('[ClientV2] reserved admission challenges omit local reservation intent');
            }
            return Object.freeze({
                roomId,
                reserveOperationId,
                mlsGroupId: expectedMlsGroupId,
                challenges: Object.freeze(challenges)
            });
        },

        async storeReservedRoomAdmissionAuthorizations(payload = {}) {
            const roomId = normalizeId(payload.roomId);
            const reserveOperationId = normalizeId(payload.reserveOperationId);
            const authorizationOperationId = normalizeId(payload.authorizationOperationId);
            const ownerDeviceId = normalizeId(payload.ownerDeviceId);
            const signedRoomAdmissionAuthorizations = Array.isArray(payload.signedRoomAdmissionAuthorizations)
                ? payload.signedRoomAdmissionAuthorizations.map((evidence, index) =>
                    toSignedRoomAdmissionAuthorizationWire(
                        evidence,
                        `storeReservedRoomAdmissionAuthorizations.signedRoomAdmissionAuthorizations[${index}]`
                    ))
                : [];
            if (
                !roomId
                || !reserveOperationId
                || !authorizationOperationId
                || !ownerDeviceId
                || signedRoomAdmissionAuthorizations.length === 0
            ) {
                throw new Error(
                    '[ClientV2] storeReservedRoomAdmissionAuthorizations requires exact signed authorization intent'
                );
            }
            const expectedAuthorizationIds = new Set(
                signedRoomAdmissionAuthorizations.map((evidence) =>
                    requireCanonicalId(
                        evidence.authorization.authorizationId,
                        'storeReservedRoomAdmissionAuthorizations.authorization.authorizationId'
                    ))
            );
            if (expectedAuthorizationIds.size !== signedRoomAdmissionAuthorizations.length) {
                throw new Error(
                    '[ClientV2] storeReservedRoomAdmissionAuthorizations requires unique authorization IDs'
                );
            }
            const response = await request('storeReservedRoomAdmissionAuthorizations', {
                roomId,
                reserveOperationId,
                authorizationOperationId,
                ownerDeviceId,
                signedRoomAdmissionAuthorizations
            });
            const data = requireExactFields(
                getResponseData(response),
                ['roomId', 'reserveOperationId', 'authorizationOperationId', 'authorizations'],
                'storeReservedRoomAdmissionAuthorizations response'
            );
            if (
                data.roomId !== roomId
                || data.reserveOperationId !== reserveOperationId
                || data.authorizationOperationId !== authorizationOperationId
                || !Array.isArray(data.authorizations)
                || data.authorizations.length !== signedRoomAdmissionAuthorizations.length
            ) {
                throw new Error('[ClientV2] storeReservedRoomAdmissionAuthorizations returned an invalid DTO');
            }
            const seenAuthorizationIds = new Set();
            const authorizations = data.authorizations.map((authorization, index) => {
                const normalized = Object.freeze(normalizeStoredRoomAdmissionAuthorization(
                    authorization,
                    `storeReservedRoomAdmissionAuthorizations response.authorizations[${index}]`,
                    roomId
                ));
                if (
                    !expectedAuthorizationIds.has(normalized.authorizationId)
                    || seenAuthorizationIds.has(normalized.authorizationId)
                ) {
                    throw new Error(
                        '[ClientV2] stored room admission authorizations do not equal the locally signed set'
                    );
                }
                seenAuthorizationIds.add(normalized.authorizationId);
                return normalized;
            });
            return Object.freeze({
                roomId,
                reserveOperationId,
                authorizationOperationId,
                authorizations: Object.freeze(authorizations)
            });
        },
        async createPrivateRoomAdmissionAuthorizationChallenges(payload = {}) {
            const roomId = normalizeId(payload.roomId);
            const ownerDeviceId = normalizeId(payload.ownerDeviceId);
            const expectedMlsGroupId = normalizeId(payload.expectedMlsGroupId);
            const targetUserIds = normalizePrivateRoomAdmissionTargetUserIds(
                payload.targetUserIds,
                'createPrivateRoomAdmissionAuthorizationChallenges.targetUserIds'
            );
            const expectedTargets = new Set(targetUserIds);
            if (
                !roomId
                || !ownerDeviceId
                || !expectedMlsGroupId
                || expectedTargets.size !== targetUserIds.length
            ) {
                throw new Error('[ClientV2] createPrivateRoomAdmissionAuthorizationChallenges requires unique local target intent');
            }
            const response = await request('createPrivateRoomAdmissionAuthorizationChallenges', {
                roomId,
                ownerDeviceId,
                targetUserIds
            });
            const data = requireExactFields(
                getResponseData(response),
                ['roomId', 'ownerUserId', 'ownerDeviceId', 'challenges'],
                'createPrivateRoomAdmissionAuthorizationChallenges response'
            );
            const ownerUserId = requireCanonicalId(
                data.ownerUserId,
                'createPrivateRoomAdmissionAuthorizationChallenges response.ownerUserId'
            );
            if (
                data.roomId !== roomId
                || data.ownerDeviceId !== ownerDeviceId
                || !Array.isArray(data.challenges)
                || data.challenges.length !== targetUserIds.length
            ) {
                throw new Error('[ClientV2] createPrivateRoomAdmissionAuthorizationChallenges returned an invalid DTO');
            }
            const seenTargets = new Set();
            const seenAuthorizationIds = new Set();
            const challenges = data.challenges.map((challenge, index) => {
                const targetUserId = requireCanonicalId(
                    challenge?.targetUserId,
                    `createPrivateRoomAdmissionAuthorizationChallenges.challenges[${index}].targetUserId`
                );
                if (!expectedTargets.has(targetUserId) || seenTargets.has(targetUserId)) {
                    throw new Error('[ClientV2] admission challenge targets do not equal local request intent');
                }
                const normalized = normalizeRoomAdmissionAuthorizationChallenge(challenge, {
                    label: `createPrivateRoomAdmissionAuthorizationChallenges.challenges[${index}]`,
                    roomId,
                    ownerDeviceId,
                    ownerUserId,
                    expectedMlsGroupId,
                    expectedTargetUserId: targetUserId
                });
                if (seenAuthorizationIds.has(normalized.authorizationId)) {
                    throw new Error('[ClientV2] admission challenge authorizationId values must be unique');
                }
                seenTargets.add(targetUserId);
                seenAuthorizationIds.add(normalized.authorizationId);
                return normalized;
            });
            if (seenTargets.size !== expectedTargets.size) {
                throw new Error('[ClientV2] admission challenges omit locally requested targets');
            }
            return Object.freeze({
                roomId,
                ownerUserId,
                ownerDeviceId,
                challenges: Object.freeze(challenges)
            });
        },
        async addPrivateRoomMember(payload = {}) {
            const roomId = normalizeId(payload.roomId);
            const ownerDeviceId = normalizeId(payload.ownerDeviceId);
            const signedRoomAdmissionAuthorizations = Array.isArray(payload.signedRoomAdmissionAuthorizations)
                ? payload.signedRoomAdmissionAuthorizations.map((evidence, index) =>
                    toSignedRoomAdmissionAuthorizationWire(
                        evidence,
                        `addPrivateRoomMember.signedRoomAdmissionAuthorizations[${index}]`
                    ))
                : [];
            if (!roomId || !ownerDeviceId) {
                throw new Error('[ClientV2] addPrivateRoomMember requires roomId and ownerDeviceId');
            }
            if (signedRoomAdmissionAuthorizations.length === 0) {
                throw new Error('[ClientV2] addPrivateRoomMember requires signedRoomAdmissionAuthorizations');
            }
            const response = await request('addPrivateRoomMember', {
                roomId,
                ownerDeviceId,
                signedRoomAdmissionAuthorizations
            });
            const data = requireExactFields(
                getResponseData(response),
                ['roomId', 'admissionOperationId', 'authorizations'],
                'addPrivateRoomMember response'
            );
            const admissionOperationId = requireCanonicalId(
                data.admissionOperationId,
                'addPrivateRoomMember response.admissionOperationId'
            );
            if (
                data.roomId !== roomId
                || !Array.isArray(data.authorizations)
                || data.authorizations.length !== signedRoomAdmissionAuthorizations.length
            ) {
                throw new Error('[ClientV2] addPrivateRoomMember returned an invalid DTO');
            }
            const authorizations = data.authorizations.map((authorization, index) => (
                Object.freeze(normalizePendingPrivateRoomInviteDTO(
                    authorization,
                    `addPrivateRoomMember response.authorizations[${index}]`
                ))
            ));
            return Object.freeze({
                roomId,
                admissionOperationId,
                authorizations: Object.freeze(authorizations)
            });
        },

        async transferPrivateRoomOwnership({ roomId, successorUserId } = {}) {
            const normalizedRoomId = (roomId ?? '');
            const normalizedSuccessor = (successorUserId ?? '');
            if (!normalizedRoomId) {
                throw new Error('[ClientV2] transferPrivateRoomOwnership requires roomId');
            }
            if (!normalizedSuccessor) {
                throw new Error('[ClientV2] transferPrivateRoomOwnership requires successorUserId');
            }
            if (typeof conversationCryptoManager.transferPrivateRoomOwnership !== 'function') {
                throw new Error('[ClientV2] cryptographic ownership transition is unavailable');
            }
            return await conversationCryptoManager.transferPrivateRoomOwnership({
                roomId: normalizedRoomId,
                successorUserId: normalizedSuccessor
            });
        },

        async preparePrivateRoomPurge({ roomId } = {}) {
            const normalizedRoomId = normalizeId(roomId);
            if (!normalizedRoomId) {
                throw new Error('[ClientV2] preparePrivateRoomPurge requires roomId');
            }
            const payload = assertPreparePrivateRoomPurgeRequest({ roomId: normalizedRoomId });
            const response = await request('preparePrivateRoomPurge', payload);
            let data;
            try {
                data = assertPrivateRoomPurgePreparedDTO(getResponseData(response));
            } catch {
                throw new Error('[ClientV2] preparePrivateRoomPurge returned an invalid DTO');
            }
            if (data.roomId !== normalizedRoomId) {
                throw new Error('[ClientV2] preparePrivateRoomPurge returned an invalid DTO');
            }
            return {
                roomId: data.roomId,
                purgeOperationId: data.purgeOperationId,
                zeroCryptoPredicateHash: data.zeroCryptoPredicateHash,
                expiresAt: data.expiresAt,
                confirmationPayload: data.confirmationPayload,
                wouldPurge: true
            };
        },

        async confirmPrivateRoomPurge({ roomId, purgeOperationId, proof } = {}) {
            const normalizedRoomId = normalizeId(roomId);
            const normalizedPurgeOperationId = normalizeId(purgeOperationId);
            if (!normalizedRoomId || !normalizedPurgeOperationId) {
                throw new Error('[ClientV2] confirmPrivateRoomPurge requires roomId and purgeOperationId');
            }
            const payload = assertConfirmPrivateRoomPurgeRequest({
                roomId: normalizedRoomId,
                purgeOperationId: normalizedPurgeOperationId,
                proof
            });
            const response = await request('confirmPrivateRoomPurge', payload);
            let data;
            try {
                data = assertPrivateRoomPurgedDTO(getResponseData(response));
            } catch {
                throw new Error('[ClientV2] confirmPrivateRoomPurge returned an invalid DTO');
            }
            if (data.roomId !== normalizedRoomId || data.purgeOperationId !== normalizedPurgeOperationId) {
                throw new Error('[ClientV2] confirmPrivateRoomPurge returned an invalid DTO');
            }
            return {
                roomId: data.roomId,
                purgeOperationId: data.purgeOperationId,
                purged: true,
                revokedAdmissionAuthorizationCount: Number(data.revokedAdmissionAuthorizationCount),
                activeAppMemberCount: Number(data.activeAppMemberCount),
                activeMlsLeafCount: Number(data.activeMlsLeafCount)
            };
        },

        getDiagnostics() {
            return clone(diagnostics);
        },

        async stop() {
            if (stopped) {
                return;
            }
            stopped = true;
            diagnostics.ready = false;
            const cleanupPromises = [];
            for (const operation of activeUploadOperations) {
                cleanupPromises.push(operation.cleanup('[ClientV2] conversation transport stopped'));
            }
            const results = await Promise.allSettled(cleanupPromises);
            const failures = results
                .filter((result) => result.status === 'rejected')
                .map((result) => result.reason);
            if (failures.length > 0) {
                throw new AggregateError(failures, '[ClientV2] conversation transport upload cleanup failed');
            }
        }
    });
}

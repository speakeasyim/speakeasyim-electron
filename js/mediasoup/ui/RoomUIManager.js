import { createRoomPrivacyAdmission } from '../../room/roomPrivacyAdmission.js';
import { FORUM_OPERATION_RETIRED_CODE } from '../../client-v2/shared/plaintextForumWriteAdmission.js';
import { EventEmitter } from '../core/EventEmitter.js';
import { assertExactClientRoomDTO } from '../../../shared/roomDtoContract.mjs';
import { isExpectedPreconditionError, isTemporaryServerRefusal } from '../../client-v2/shared/preconditionErrorCodes.js';
import { isConnectionCancellation, isSocketCallbackCancellation, isSocketCallbackTimeout } from '../../socketHandlers/socketMessages.js';
import { AUTHENTICATED_INGRESS_RATE_LIMIT_POLICY_ID, DIRECTORY_READ_RATE_LIMIT_POLICY_ID, rateLimitRetryAfterMs } from '../../../shared/rateLimitContract.mjs';

const CLASSIFICATION_ADMISSIONS = new WeakMap();
const ROOM_DIRECTORY_REQUEST_OWNER = 'room-directory';
const ROOM_DIRECTORY_RETRY_DELAYS_MS = Object.freeze([2000, 5000, 15000, 30000]);
const ROOM_DIRECTORY_TEMPORARY_FAILURE_TEXT = "Can't reach the server to refresh rooms. Retrying automatically.";

function directoryRetryAfterMs(error) {
    return rateLimitRetryAfterMs(error, DIRECTORY_READ_RATE_LIMIT_POLICY_ID)
        ?? rateLimitRetryAfterMs(error, AUTHENTICATED_INGRESS_RATE_LIMIT_POLICY_ID);
}

const PINNED_TEXT_ROOM_CLASSIFICATION = Object.freeze({ roomType: 'text', encryptionMode: 'mls_v2' });
const PINNED_VOICE_ROOM_CLASSIFICATION = Object.freeze({ roomType: 'voice', encryptionMode: 'media_mls_v1' });

const LISTED_ROOM_PEER_FIELDS = Object.freeze([
    'id',
    'userId',
    'displayName',
    'avatarUrl',
    'avatarVersion',
    'avatarHash',
    'producers'
]);
const LISTED_ROOM_PEER_FIELD_SET = new Set(LISTED_ROOM_PEER_FIELDS);
const LISTED_ROOM_PEER_PRODUCER_FIELDS = Object.freeze([
    'id',
    'kind',
    'appData'
]);
const LISTED_ROOM_PEER_PRODUCER_FIELD_SET = new Set(LISTED_ROOM_PEER_PRODUCER_FIELDS);

function normalizeString(value) {
    return (value ?? '');
}


function validateExactObjectFields(value, allowedFields, forbiddenFields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }

    for (const fieldName of Object.keys(value)) {
        if (forbiddenFields?.has(fieldName)) {
            if (fieldName === 'id') {
                throw new Error(`${label} must use canonical roomId, not id`);
            }
            if (fieldName === 'chatChannelId') {
                throw new Error(`${label} must not include chatChannelId`);
            }
            throw new Error(`${label} must not include forbidden field ${fieldName}`);
        }
        if (!allowedFields.has(fieldName)) {
            throw new Error(`${label} includes unknown field ${fieldName}`);
        }
    }
}

function normalizeListedRoomPeerProducer(producer, roomId, peerId) {
    validateExactObjectFields(
        producer,
        LISTED_ROOM_PEER_PRODUCER_FIELD_SET,
        null,
        `[RoomUIManager] Listed room ${roomId} peer ${peerId} producer`
    );

    const producerId = normalizeString(producer.id);
    if (!producerId) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} producer is missing canonical id`);
    }
    const kind = normalizeString(producer.kind);
    if (!['audio', 'video'].includes(kind)) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} producer ${producerId} has invalid kind`);
    }
    if (
        producer.appData !== undefined &&
        (!producer.appData || typeof producer.appData !== 'object' || Array.isArray(producer.appData))
    ) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} producer ${producerId} has invalid appData`);
    }

    return {
        id: producerId,
        kind,
        ...(producer.appData === undefined ? {} : { appData: { ...producer.appData } })
    };
}

function normalizeListedRoomPeer(peer, roomId) {
    validateExactObjectFields(
        peer,
        LISTED_ROOM_PEER_FIELD_SET,
        null,
        `[RoomUIManager] Listed room ${roomId} peer`
    );

    const peerId = normalizeString(peer.id);
    if (!peerId) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer is missing canonical id`);
    }
    const userId = normalizeString(peer.userId);
    if (!userId) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} is missing canonical userId`);
    }
    const displayName = normalizeString(peer.displayName);
    if (!displayName) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} is missing canonical displayName`);
    }
    if (peer.avatarUrl != null && typeof peer.avatarUrl !== 'string') {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} has invalid avatarUrl`);
    }
    if (
        peer.avatarVersion != null
        && (!Number.isSafeInteger(peer.avatarVersion) || peer.avatarVersion <= 0)
    ) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} has invalid avatarVersion`);
    }
    if (peer.avatarHash != null && typeof peer.avatarHash !== 'string') {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} has invalid avatarHash`);
    }
    if (!Array.isArray(peer.producers)) {
        throw new Error(`[RoomUIManager] Listed room ${roomId} peer ${peerId} has non-array canonical producers`);
    }

    return {
        id: peerId,
        userId,
        displayName,
        avatarUrl: peer.avatarUrl == null ? null : peer.avatarUrl,
        avatarVersion: peer.avatarVersion == null ? null : peer.avatarVersion,
        avatarHash: peer.avatarHash == null ? null : peer.avatarHash,
        producers: peer.producers.map((producer) => normalizeListedRoomPeerProducer(producer, roomId, peerId))
    };
}

function currentUserPrivateRoomMembership(room, currentUserId) {
    if (!room || room.isPrivate !== true || !currentUserId || !Array.isArray(room.members)) {
        return null;
    }
    const member = room.members.find((entry) => normalizeString(entry?.userId) === currentUserId);
    if (!member || member.membershipLifecycleState !== 'active') {
        return null;
    }
    const membershipGeneration = Number(member.membershipGeneration);
    if (!Number.isSafeInteger(membershipGeneration) || membershipGeneration <= 0) {
        throw new Error('[RoomUIManager] private-room membership-loss detection requires positive membershipGeneration');
    }
    return {
        userId: currentUserId,
        membershipGeneration
    };
}

function isTextRoomMlsV2(room) {
    return normalizeString(room?.roomType).toLowerCase() === 'text' &&
        normalizeString(room?.encryptionMode) === 'mls_v2';
}

function contradictsPin(pin, room) {
    return pin !== null && (room.roomType !== pin.roomType || room.encryptionMode !== pin.encryptionMode);
}

function isVoiceRoomMediaMlsV1(room) {
    return normalizeString(room?.roomType).toLowerCase() === 'voice' &&
        normalizeString(room?.encryptionMode) === 'media_mls_v1';
}

function pinnedClassificationOf(room) {
    if (isTextRoomMlsV2(room)) {
        return PINNED_TEXT_ROOM_CLASSIFICATION;
    }
    if (isVoiceRoomMediaMlsV1(room)) {
        return PINNED_VOICE_ROOM_CLASSIFICATION;
    }
    return null;
}

function pinEntryOf(room) {
    const classification = pinnedClassificationOf(room);
    return classification === null ? null : { roomId: room.roomId, ...classification };
}

function roomMlsAccessLosses(previousRooms, nextRooms, currentUserId, isRoomMls) {
    const nextByRoomId = new Map();
    for (const room of nextRooms) {
        const roomId = normalizeString(room?.roomId);
        if (roomId) {
            nextByRoomId.set(roomId, room);
        }
    }
    const losses = [];
    for (const previousRoom of previousRooms) {
        const roomId = normalizeString(previousRoom?.roomId);
        if (!roomId || !isRoomMls(previousRoom)) {
            continue;
        }
        const nextRoom = nextByRoomId.get(roomId) || null;
        const previousMembership = previousRoom?.isPrivate === true && currentUserId
            ? currentUserPrivateRoomMembership(previousRoom, currentUserId)
            : null;
        if (!nextRoom) {
            losses.push({
                roomId,
                membershipGeneration: previousMembership?.membershipGeneration ?? null,
                reason: 'listed-room-missing'
            });
            continue;
        }
        if (previousRoom?.isPrivate !== true || !currentUserId) {
            continue;
        }
        if (!previousMembership || currentUserPrivateRoomMembership(nextRoom, currentUserId)) {
            continue;
        }
        losses.push({
            roomId,
            membershipGeneration: previousMembership.membershipGeneration,
            reason: 'private-membership-lost'
        });
    }
    return losses;
}

export class RoomUIManager extends EventEmitter {
    constructor(dependencies) {
        super();
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('RoomUIManager requires a dependencies object');
        }

        const requiredFunctions = [
            'requestRooms',
            'createRoomRefreshOperationLease',
            'getConnectionGeneration',
            'getCurrentUserId',
            'getMLSGroupManager',
            'getActiveVoiceSession',
            'getRoomsData',
            'setRoomsData',
            'setRemovedRooms',
            'setClassificationRefusedRooms',
            'getActiveServerProfileId',
            'resetRoomDirectoryState',
            'resetTextRoomMlsEnrollmentAfterAccessLoss',
            'queueTextRoomMlsEnrollment',
            'renderRoomsList'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`RoomUIManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.requestRooms = dependencies.requestRooms;
        this._createRoomRefreshOperationLease = dependencies.createRoomRefreshOperationLease;
        this.getConnectionGeneration = dependencies.getConnectionGeneration;
        this.getCurrentUserId = dependencies.getCurrentUserId;
        this.getMLSGroupManager = dependencies.getMLSGroupManager;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getRoomsData = dependencies.getRoomsData;
        this.setRoomsData = dependencies.setRoomsData;
        this.setRemovedRooms = dependencies.setRemovedRooms;
        this.setClassificationRefusedRooms = dependencies.setClassificationRefusedRooms;
        this.getActiveServerProfileId = dependencies.getActiveServerProfileId;
        this.resetRoomDirectoryState = dependencies.resetRoomDirectoryState;
        this.resetTextRoomMlsEnrollmentAfterAccessLoss = dependencies.resetTextRoomMlsEnrollmentAfterAccessLoss;
        this.queueTextRoomMlsEnrollment = dependencies.queueTextRoomMlsEnrollment;
        this.renderRoomsList = dependencies.renderRoomsList;
        this.socket = null;
        this._roomRefreshInFlight = null;
        this._pendingRoomRefreshArgs = null;
        this._roomRefreshGeneration = 0;
        this._directoryLifetime = {};
        this._appliedDirectory = Object.freeze({ connectionGeneration: 0, directoryRevision: 0 });
        this._admittedDirectoryPublications = new Set();
        this._directoryPublicationTail = Promise.resolve();
        if (!dependencies.roomClassificationPinStore
            || ['load', 'pin', 'pinOf', 'evidence'].some(name => typeof dependencies.roomClassificationPinStore[name] !== 'function')) {
            throw new Error('RoomUIManager requires roomClassificationPinStore');
        }
        this._pinStore = dependencies.roomClassificationPinStore;
        this._roomPrivacy = createRoomPrivacyAdmission({
            readEvidence: (...args) => this._pinStore.load(...args),
            readPin: (profileId, roomId) => this._pinStore.pinOf(profileId, roomId)
        });
        this._classificationRefusals = new Map();
        this._destroyed = false;
        this._roomRefreshCancellations = new WeakSet();
        this._directoryAvailability = 'current';
        this._directoryRetry = null;
        this._directoryRetryAttempt = 0;
        this._roomDirectoryRefreshDiagnostics = {
            source: 'RoomUIManager.roomDirectoryRefresh',
            temporaryFailureCount: 0,
            retryScheduledCount: 0,
            retryRunCount: 0,
            lastRetryDelayMs: null,
            refreshCallCount: 0,
            coalescedCallCount: 0,
            fetchCount: 0,
            appliedResponseCount: 0,
            staleResponseSkipCount: 0,
            staleScopeRejectionCount: 0,
            staleScopeSkipCount: 0,
            lastRejectedScope: null,
            lastAppliedRefreshGeneration: 0,
            membershipLossRetirementCount: 0,
            lastMembershipLossRetirement: null
        };
    }

    _activeServerProfileId() {
        const profileId = normalizeString(this.getActiveServerProfileId());
        if (!profileId) throw new Error('[RoomUIManager] room classification pins require an active server profile');
        return profileId;
    }

    async classificationPinReader(authority = {}) {
        let owner = CLASSIFICATION_ADMISSIONS.get(authority);
        if (!owner) {
            const profileId = normalizeString(this.getActiveServerProfileId());
            owner = { profileId, userId: this.getCurrentUserId(),
                generation: this.getConnectionGeneration(), manager: this, lifetime: this._directoryLifetime, retired: !profileId };
            CLASSIFICATION_ADMISSIONS.set(authority, owner);
        }
        if (!owner.isCurrent) owner.isCurrent = manager => {
            if (manager !== owner.manager || this._destroyed || this._isDirectoryPublisherFenced(owner)
                || owner.generation !== this.getConnectionGeneration()) owner.retired = true;
            return !owner.retired;
        };
        const privacy = await this._roomPrivacy.read(owner.profileId);
        const reader = roomId => {
            if (!owner.isCurrent(this)) return Object.freeze({ outcome: 'refused', code: FORUM_OPERATION_RETIRED_CODE, roomId });
            return privacy(roomId);
        };
        reader.status = privacy.status;
        return reader;
    }

    async pinEncryptedRooms(roomIds, clientId) {
        if (!Array.isArray(roomIds)) throw new TypeError('[RoomUIManager] pinEncryptedRooms requires room ids');
        const profileId = this._activeServerProfileId();
        const entries = roomIds.map(roomId => {
            const normalizedRoomId = normalizeString(roomId);
            if (!normalizedRoomId) throw new TypeError('[RoomUIManager] pinEncryptedRooms requires non-empty room ids');
            return { roomId: normalizedRoomId, ...PINNED_TEXT_ROOM_CLASSIFICATION };
        });
        try { await this._pinStore.pin(profileId, entries); }
        catch (error) { this.logger.client.debug('[RoomUIManager] Room privacy persistence remains pending', { error }); }
        return await this.refreshEncryptionClassification(profileId, clientId);
    }

    async refreshEncryptionClassification(profileId, clientId) {
        if (profileId !== normalizeString(this.getActiveServerProfileId()) || this._destroyed) return null;
        if (!this.getRoomsData().some(room => contradictsPin(this._pinStore.pinOf(profileId, room.roomId), room))) return null;
        return await this._publishDirectory(
            previousRooms => previousRooms, clientId,
            { source: 'client-v2-room-classification-pin' }, false
        );
    }

    _normalizeListedRoom(room) {
        assertExactClientRoomDTO(room, '[RoomUIManager] Listed room payload');

        const roomId = normalizeString(room.roomId);
        const roomName = normalizeString(room.name);
        const roomType = normalizeString(room.roomType).toLowerCase();
        const encryptionMode = normalizeString(room.encryptionMode);
        return {
            roomId,
            name: roomName,
            roomType,
            encryptionMode,
            maxFileSize: room.maxFileSize,
            isPrivate: room.isPrivate,
            privateRoomKind: room.privateRoomKind,
            members: room.members,
            canJoin: room.canJoin,
            peerCount: room.peerCount,
            peers: room.peers.map((peer) => normalizeListedRoomPeer(peer, roomId))
        };
    }

    createRoomRefreshOperationLease(socket, clientId) {
        this._assertLifecycleGeneration(
            this._roomRefreshGeneration,
            'createRoomRefreshOperationLease'
        );
        const lease = this._createRoomRefreshOperationLease(socket, clientId);
        if (
            !lease
            || lease.source !== 'client-v2-room-refresh-operation-lease'
            || typeof lease.assertCurrent !== 'function'
            || typeof lease.isCancellation !== 'function'
        ) {
            throw new Error(
                '[RoomUIManager] createRoomRefreshOperationLease must return a canonical room-refresh lease'
            );
        }
        this.assertRoomRefreshOperationLease(lease, 'createRoomRefreshOperationLease');
        return lease;
    }

    getAdmittedDirectoryRevision(connectionGeneration) {
        const revisions = [...this._admittedDirectoryPublications]
            .filter((publication) => !this._isDirectoryPublisherFenced(publication)
                && publication.authority.connectionGeneration === connectionGeneration && publication.authority.directoryRevision !== null)
            .map(({ authority }) => authority.directoryRevision);
        if (connectionGeneration === this._appliedDirectory.connectionGeneration) {
            revisions.push(this._appliedDirectory.directoryRevision);
        }
        return Math.max(0, ...revisions);
    }

    _isDirectoryPublisherFenced({ lifetime, isPublisherCurrent, profileId, userId }) {
        if (!profileId || profileId !== normalizeString(this.getActiveServerProfileId()) || userId !== this.getCurrentUserId()) return true;
        return lifetime !== this._directoryLifetime || isPublisherCurrent?.() === false;
    }

    _isDirectoryPublicationStale(publication, operation) {
        if (this._destroyed) {
            throw this._createRoomRefreshLifecycleError(operation, publication.lifecycleGeneration, this._roomRefreshGeneration, true);
        }
        if (this._isDirectoryPublisherFenced(publication)) {
            return true;
        }
        return publication.authority.connectionGeneration < Math.max(Number(this.getConnectionGeneration()), this._appliedDirectory.connectionGeneration);
    }

    _admitDirectoryPublication(publication) {
        const { connectionGeneration, directoryRevision } = publication.authority;
        if (this._isDirectoryPublicationStale(publication, 'applyListedRoomsSnapshot admission')) {
            return false;
        }
        if (directoryRevision !== null && directoryRevision <= this.getAdmittedDirectoryRevision(connectionGeneration)) {
            return false;
        }
        this._admittedDirectoryPublications.add(publication);
        return true;
    }

    _isLifecycleGenerationCurrent(generation) {
        return !this._destroyed && generation === this._roomRefreshGeneration;
    }

    _createRoomRefreshLifecycleError(operation, generation, currentGeneration, destroyed) {
        const error = new Error(
            `[RoomUIManager] ${operation} rejected because the room directory lifecycle changed`
        );
        error.code = 'CLIENT_V2_OPERATION_CANCELLED';
        error.generation = generation;
        error.currentGeneration = currentGeneration;
        error.operation = operation;
        error.reason = destroyed ? 'room-directory-destroyed' : 'room-refresh-superseded';
        this._roomRefreshCancellations.add(error);
        return error;
    }

    isRoomRefreshCancellation(error) {
        return this._roomRefreshCancellations.has(error);
    }

    _assertLifecycleGeneration(generation, operation) {
        if (this._isLifecycleGenerationCurrent(generation)) {
            return;
        }
        throw this._createRoomRefreshLifecycleError(
            operation,
            generation,
            this._roomRefreshGeneration,
            this._destroyed
        );
    }

    _recordRejectedRoomRefreshScope(operationLease, operation, error) {
        this._roomDirectoryRefreshDiagnostics.staleScopeRejectionCount += 1;
        this._roomDirectoryRefreshDiagnostics.lastRejectedScope = {
            operation,
            connectionGeneration: Number.isSafeInteger(operationLease?.connectionGeneration)
                ? operationLease.connectionGeneration
                : null,
            clientId: normalizeString(operationLease?.clientId) || null,
            activeServerProfileId: normalizeString(operationLease?.activeServerProfileId) || null,
            code: normalizeString(error?.code) || null
        };
    }

    assertRoomRefreshOperationLease(operationLease, operation) {
        this._assertLifecycleGeneration(this._roomRefreshGeneration, operation);
        if (
            !operationLease
            || operationLease.source !== 'client-v2-room-refresh-operation-lease'
            || typeof operationLease.assertCurrent !== 'function'
            || typeof operationLease.isCancellation !== 'function'
        ) {
            throw new Error('[RoomUIManager] refresh requires a canonical room-refresh operation lease');
        }
        try {
            operationLease.assertCurrent(operation);
        } catch (error) {
            if (operationLease.isCancellation(error)) this._roomRefreshCancellations.add(error);
            this._recordRejectedRoomRefreshScope(operationLease, operation, error);
            throw error;
        }
    }


    _mergeActiveVoicePeerStateIntoListedRooms(rooms = []) {
        const activeVoiceSession = this.getActiveVoiceSession();
        const activeRoomId = normalizeString(activeVoiceSession?.roomId);
        if (!activeRoomId) {
            return rooms;
        }
        const activeRoom = rooms.find((room) => (
            normalizeString(room?.roomId) === activeRoomId
            && room?.roomType === 'voice'
        ));
        if (!activeRoom) {
            return rooms;
        }
        if (typeof activeVoiceSession.reconcileDirectoryRoomSnapshot !== 'function') {
            throw new Error('[RoomUIManager] active VoiceSession is missing directory reconciliation authority');
        }
        const livePeers = activeVoiceSession.reconcileDirectoryRoomSnapshot(activeRoom);
        if (!Array.isArray(livePeers)) {
            throw new Error('[RoomUIManager] active VoiceSession returned an invalid directory peer snapshot');
        }
        return rooms.map((room) => {
            if (normalizeString(room?.roomId) !== activeRoomId || room?.roomType !== 'voice') {
                return room;
            }
            return {
                ...room,
                peerCount: livePeers.length,
                peers: livePeers
            };
        });
    }

    _createRenderInput(directorySnapshot, clientId) {
        if (
            !directorySnapshot
            || directorySnapshot.source !== 'client-v2-room-directory-state'
            || directorySnapshot.version !== 1
            || !Number.isSafeInteger(directorySnapshot.revision)
            || !Array.isArray(directorySnapshot.rooms)
        ) {
            throw new Error('[RoomUIManager] directory state returned an invalid revisioned snapshot');
        }
        return Object.freeze({
            source: 'client-v2-room-render-input-v1',
            directory: directorySnapshot,
            clientId: normalizeString(clientId)
        });
    }

    async applyListedRoomsSnapshot(rooms, clientId, options = {}) {
        if (!Array.isArray(rooms)) {
            throw new Error('[RoomUIManager] applyListedRoomsSnapshot requires an array of rooms');
        }
        return await this._publishDirectory(() => rooms, clientId, options, true);
    }

    async upsertListedRoom(room, clientId, source, options = {}) {
        const roomId = normalizeString(room?.roomId);
        if (!roomId) {
            throw new Error('[RoomUIManager] upsertListedRoom requires a listed room');
        }
        return await this._publishDirectory(
            (previousRooms) => [...previousRooms.filter((entry) => entry.roomId !== roomId), room],
            clientId,
            { ...options, source },
            false
        );
    }

    async _publishDirectory(resolveRooms, clientId, options, replacesListing) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new Error('[RoomUIManager] applyListedRoomsSnapshot options must be an object');
        }
        if (options.removedRooms !== undefined && !Array.isArray(options.removedRooms)) {
            throw new TypeError('[RoomUIManager] removedRooms must be an array');
        }
        if (options.assertBeforeApply !== undefined && typeof options.assertBeforeApply !== 'function') {
            throw new Error('[RoomUIManager] applyListedRoomsSnapshot assertBeforeApply must be a function');
        }
        if (options.isPublisherCurrent !== undefined && typeof options.isPublisherCurrent !== 'function') {
            throw new Error('[RoomUIManager] applyListedRoomsSnapshot isPublisherCurrent must be a function');
        }

        const publicationAuthority = Object.freeze({
            source: normalizeString(options.source) || 'snapshot',
            connectionGeneration: options.connectionGeneration === undefined
                ? Number(this.getConnectionGeneration())
                : Number(options.connectionGeneration),
            directoryRevision: options.directoryRevision ?? null
        });
        if (
            !Number.isSafeInteger(publicationAuthority.connectionGeneration)
            || publicationAuthority.connectionGeneration < 1
        ) {
            throw new Error('[RoomUIManager] directory publication requires a positive connection generation');
        }
        if (
            publicationAuthority.directoryRevision !== null
            && (
                !Number.isSafeInteger(publicationAuthority.directoryRevision)
                || publicationAuthority.directoryRevision < 1
            )
        ) {
            throw new Error('[RoomUIManager] directory publication requires a positive directory revision');
        }
        const publication = Object.freeze({
            authority: publicationAuthority,
            lifecycleGeneration: this._roomRefreshGeneration,
            lifetime: this._directoryLifetime,
            profileId: this._activeServerProfileId(), userId: this.getCurrentUserId(),
            isPublisherCurrent: options.isPublisherCurrent
        });
        if (!this._admitDirectoryPublication(publication)) {
            return null;
        }
        const turn = this._directoryPublicationTail.then(() => this._publishListedRoomsSnapshot(
            resolveRooms,
            clientId,
            options,
            publication,
            replacesListing
        )).finally(() => this._admittedDirectoryPublications.delete(publication));
        this._directoryPublicationTail = turn.then(() => undefined, () => undefined);
        return await turn;
    }

    async _publishListedRoomsSnapshot(resolveRooms, clientId, options, publication, replacesListing) {
        if (this._isDirectoryPublicationStale(publication, 'applyListedRoomsSnapshot start')) {
            return null;
        }
        const profileId = this._activeServerProfileId();
        const listedRooms = resolveRooms(this.getRoomsData()).map(room => this._normalizeListedRoom(room));
        try { await this._pinStore.pin(profileId, listedRooms.map(pinEntryOf).filter(entry => entry !== null)); }
        catch (error) { this.logger.client.debug('[RoomUIManager] Room privacy persistence remains pending during listing', { error }); }
        if (this._isDirectoryPublicationStale(publication, 'applyListedRoomsSnapshot pin load')) return null;
        const publicationAuthority = publication.authority;
        const previousRooms = this.getRoomsData();
        if (!Array.isArray(previousRooms)) {
            throw new Error('[RoomUIManager] getRoomsData must return an array for membership-loss cleanup');
        }

        const admissionBeforeRetirement = this._roomPrivacy.admitListing(profileId, listedRooms, this._classificationRefusals, replacesListing);
        const currentUserId = normalizeString(this.getCurrentUserId());
        const textAccessLosses = roomMlsAccessLosses(previousRooms, listedRooms, currentUserId, isTextRoomMlsV2)
            .filter((loss) => !admissionBeforeRetirement.refusals.has(loss.roomId));
        const voiceAccessLosses = roomMlsAccessLosses(previousRooms, listedRooms, currentUserId, isVoiceRoomMediaMlsV1)
            .filter((loss) => !admissionBeforeRetirement.refusals.has(loss.roomId));

        await this._retireRoomMlsStateForAccessLoss(textAccessLosses, voiceAccessLosses);
        const admitListing = await this._roomPrivacy.refreshListing(error =>
            this.logger.client.debug('[RoomUIManager] Listing uses retained room privacy evidence', { error }));
        if (this._isDirectoryPublicationStale(publication, 'applyListedRoomsSnapshot commit')) return null;
        options.assertBeforeApply?.();
        const { admittedRooms, refusals } = admitListing(profileId, listedRooms, this._classificationRefusals, replacesListing);
        for (const refusal of refusals.values()) {
            const previousRefusal = this._classificationRefusals.get(refusal.roomId);
            if (
                previousRefusal?.listed.roomType !== refusal.listed.roomType
                || previousRefusal?.listed.encryptionMode !== refusal.listed.encryptionMode
            ) {
                this.logger.client.debug('[RoomUIManager] Refused a room listing that contradicts its encrypted pin', {
                    roomId: refusal.roomId,
                    pinned: refusal.pinned,
                    listed: refusal.listed
                });
            }
        }
        this._classificationRefusals = refusals;
        this.setClassificationRefusedRooms([...refusals.values()]);
        const publicRooms = this._mergeActiveVoicePeerStateIntoListedRooms(admittedRooms);
        if (options.removedRooms !== undefined) {
            this.setRemovedRooms(options.removedRooms);
            for (const room of options.removedRooms) {
                if (room.retainedMailbox !== null) this.getMLSGroupManager().drainRetainedRoomMailbox({ roomId: room.roomId, ...room.retainedMailbox });
            }
        }
        const directorySnapshot = this.setRoomsData(publicRooms, publicationAuthority);
        if (publicationAuthority.directoryRevision !== null) {
            this._appliedDirectory = Object.freeze({
                connectionGeneration: publicationAuthority.connectionGeneration,
                directoryRevision: publicationAuthority.directoryRevision
            });
        }
        this.queueTextRoomMlsEnrollment(admittedRooms, clientId, publicationAuthority.source);
        const renderInput = this._createRenderInput(directorySnapshot, clientId);

        if (publicRooms.length === 0) {
            this.logger.client.debug('[RoomUIManager] No rooms or text channels available on snapshot');
        } else {
            this.logger.client.debug('[RoomUIManager] Applying listed room snapshot', {
                roomCount: admittedRooms.length,
                publicRoomCount: publicRooms.length,
                clientId,
                source: options.source || 'snapshot'
            });
        }
        this.renderRoomsList(renderInput);

        if (options.emitRoomsLoaded !== false) {
            this.emit('roomsLoaded', {
                rooms: admittedRooms,
                publicRooms,
                clientId,
                source: options.source || 'snapshot'
            });
        }

        return admittedRooms;
    }

    async _retireRoomMlsStateForAccessLoss(textLosses, voiceLosses) {
        if (textLosses.length === 0 && voiceLosses.length === 0) {
            return;
        }
        const manager = this.getMLSGroupManager();
        if (!manager || typeof manager.retireRoomStateForMembershipLoss !== 'function') {
            throw new Error('[RoomUIManager] room MLS access-loss cleanup requires MLSGroupManager.retireRoomStateForMembershipLoss');
        }
        const retired = [];
        for (const loss of textLosses) {
            const invalidationBarrier = this.resetTextRoomMlsEnrollmentAfterAccessLoss(loss);
            await invalidationBarrier;
            retired.push(manager.retireRoomStateForMembershipLoss(loss));
        }
        for (const loss of voiceLosses) {
            retired.push(manager.retireRoomStateForMembershipLoss(loss));
        }
        this._roomDirectoryRefreshDiagnostics.membershipLossRetirementCount += retired.length;
        this._roomDirectoryRefreshDiagnostics.lastMembershipLossRetirement = {
            source: 'RoomUIManager.applyListedRoomsSnapshot',
            retired
        };
    }

    async refreshRooms(socket, clientId, options = {}) {
        this._assertLifecycleGeneration(this._roomRefreshGeneration, 'refreshRooms start');
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new Error('[RoomUIManager] refreshRooms options must be an object');
        }
        if (options.assertBeforeApply !== undefined && typeof options.assertBeforeApply !== 'function') {
            throw new Error('[RoomUIManager] refreshRooms assertBeforeApply must be a function');
        }
        const operationLease = options.operationLease === undefined
            ? this.createRoomRefreshOperationLease(socket, clientId)
            : options.operationLease;
        this.assertRoomRefreshOperationLease(operationLease, 'refreshRooms start');

        this._roomDirectoryRefreshDiagnostics.refreshCallCount += 1;
        this._pendingRoomRefreshArgs = {
            socket,
            clientId,
            options: {
                ...options,
                operationLease
            }
        };

        if (this._roomRefreshInFlight) {
            this._roomDirectoryRefreshDiagnostics.coalescedCallCount += 1;
            return await this._roomRefreshInFlight;
        }

        this._roomRefreshInFlight = (async () => {
            let result = null;
            while (this._pendingRoomRefreshArgs) {
                const args = this._pendingRoomRefreshArgs;
                this._pendingRoomRefreshArgs = null;
                try {
                    result = await this._fetchAndApplyListedRooms(args.socket, args.clientId, args.options);
                } catch (error) {
                    if (
                        isExpectedPreconditionError(error)
                        && !this._destroyed
                        && this._pendingRoomRefreshArgs
                    ) {
                        this._roomDirectoryRefreshDiagnostics.staleScopeSkipCount += 1;
                        continue;
                    }
                    throw error;
                }
                if (result.disposition === 'temporary-failure') {
                    const latest = this._pendingRoomRefreshArgs ?? args;
                    this._pendingRoomRefreshArgs = null;
                    this._scheduleDirectoryRetry(latest.socket, latest.clientId, result.retryAfterMs);
                }
            }
            return result;
        })()
            .finally(() => {
                this._roomRefreshInFlight = null;
                this._pendingRoomRefreshArgs = null;
            });

        return await this._roomRefreshInFlight;
    }

    getRoomDirectoryRefreshDiagnostics() {
        return {
            ...JSON.parse(JSON.stringify(this._roomDirectoryRefreshDiagnostics)),
            availability: this._directoryAvailability,
            retryArmed: this._directoryRetry !== null
        };
    }

    async _fetchAndApplyListedRooms(socket, clientId, options = {}) {
        this._assertLifecycleGeneration(
            this._roomRefreshGeneration,
            '_fetchAndApplyListedRooms start'
        );
        this.socket = socket;
        const generation = ++this._roomRefreshGeneration;
        const operationLease = options.operationLease === undefined
            ? this.createRoomRefreshOperationLease(socket, clientId)
            : options.operationLease;
        let scopeRejectionRecorded = false;
        const assertOperationLease = (operation) => {
            try {
                this.assertRoomRefreshOperationLease(operationLease, operation);
            } catch (error) {
                scopeRejectionRecorded = true;
                throw error;
            }
        };

        try {
            assertOperationLease('room request start');
            this._cancelDirectoryRetry();
            this._roomDirectoryRefreshDiagnostics.fetchCount += 1;
            const result = await this.requestRooms(socket, clientId);

            if (!this._isLifecycleGenerationCurrent(generation)) {
                this._roomDirectoryRefreshDiagnostics.staleResponseSkipCount += 1;
                return { ...result, disposition: 'superseded', data: this.getRoomsData() };
            }
            assertOperationLease('room request completion');

            const listing = result === null
                ? { rooms: [], removedRooms: [], directoryRevision: null, source: 'no-room-view' }
                : { ...result.data, source: 'request' };
            const listedRooms = await this.applyListedRoomsSnapshot(listing.rooms, clientId, {
                source: listing.source,
                removedRooms: listing.removedRooms,
                connectionGeneration: operationLease.connectionGeneration,
                directoryRevision: listing.directoryRevision,
                assertBeforeApply: () => {
                    this._assertLifecycleGeneration(generation, 'room snapshot commit');
                    assertOperationLease('room snapshot commit');
                    options.assertBeforeApply?.();
                }
            });
            this._assertLifecycleGeneration(generation, 'room request result');
            assertOperationLease('room request result');
            if (listedRooms === null) {
                this._roomDirectoryRefreshDiagnostics.staleResponseSkipCount += 1;
                this._settleDirectoryAvailable();
                return { ...result, disposition: 'superseded', data: this.getRoomsData() };
            }
            this._roomDirectoryRefreshDiagnostics.appliedResponseCount += 1;
            this._roomDirectoryRefreshDiagnostics.lastAppliedRefreshGeneration = generation;
            this._settleDirectoryAvailable();
            return {
                ...result,
                disposition: 'listed',
                data: listedRooms
            };
        } catch (err) {
            if (isConnectionCancellation(err, socket)
                || isSocketCallbackCancellation(err, { socket, owner: ROOM_DIRECTORY_REQUEST_OWNER })) {
                this._roomRefreshCancellations.add(err);
            }
            if (!this._isLifecycleGenerationCurrent(generation)) {
                this._roomDirectoryRefreshDiagnostics.staleResponseSkipCount += 1;
                throw err;
            }
            if (!scopeRejectionRecorded) {
                try {
                    assertOperationLease('room request error');
                } catch (scopeError) {
                    if (isExpectedPreconditionError(scopeError)) {
                        this.logger.client.debug('Failed to get rooms:', scopeError);
                    }
                    throw scopeError;
                }
            }
            if (isSocketCallbackTimeout(err, { socket, owner: ROOM_DIRECTORY_REQUEST_OWNER }) || isTemporaryServerRefusal(err)) {
                this._roomDirectoryRefreshDiagnostics.temporaryFailureCount += 1;
                this.logger.client.debug('[RoomUIManager] Room directory is temporarily unavailable; keeping the listed rooms', err);
                this._presentDirectoryAvailability('temporarily-unavailable');
                return { disposition: 'temporary-failure', retryAfterMs: directoryRetryAfterMs(err), data: this.getRoomsData() };
            }
            if (isExpectedPreconditionError(err)) {
                if (!scopeRejectionRecorded) {
                    this._recordRejectedRoomRefreshScope(
                        operationLease,
                        'room request completion',
                        err
                    );
                }
                this.logger.client.debug('Failed to get rooms:', err);
                throw err;
            }
            this._settleDirectoryAvailable();
            this.logger.client.error('Failed to get rooms:', err);
            this._showError('Failed to load rooms from server.');
            this.emit('roomsLoadError', err);
            throw err;
        }
    }

    _settleDirectoryAvailable() {
        this._cancelDirectoryRetry();
        this._directoryRetryAttempt = 0;
        this._presentDirectoryAvailability('current');
    }

    _presentDirectoryAvailability(availability) {
        if (this._directoryAvailability === availability) {
            return;
        }
        this._directoryAvailability = availability;
        const statusElement = document.getElementById('roomDirectoryStatus');
        if (statusElement) {
            statusElement.textContent = availability === 'current' ? '' : ROOM_DIRECTORY_TEMPORARY_FAILURE_TEXT;
            statusElement.hidden = availability === 'current';
        }
    }

    _scheduleDirectoryRetry(socket, clientId, retryAfterMs) {
        this._cancelDirectoryRetry();
        const delayIndex = Math.min(this._directoryRetryAttempt, ROOM_DIRECTORY_RETRY_DELAYS_MS.length - 1);
        this._directoryRetryAttempt += 1;
        this._roomDirectoryRefreshDiagnostics.retryScheduledCount += 1;
        const retry = { socket, clientId, timer: null };
        const scheduledMs = ROOM_DIRECTORY_RETRY_DELAYS_MS[delayIndex];
        const delayMs = retryAfterMs === null ? scheduledMs : Math.max(scheduledMs, retryAfterMs);
        this._roomDirectoryRefreshDiagnostics.lastRetryDelayMs = delayMs;
        retry.timer = setTimeout(() => this._runDirectoryRetry(retry), delayMs);
        this._directoryRetry = retry;
    }

    _cancelDirectoryRetry() {
        if (this._directoryRetry === null) {
            return;
        }
        clearTimeout(this._directoryRetry.timer);
        this._directoryRetry = null;
    }

    _runDirectoryRetry(retry) {
        if (this._directoryRetry !== retry) {
            return;
        }
        this._directoryRetry = null;
        this._roomDirectoryRefreshDiagnostics.retryRunCount += 1;
        this.refreshRooms(retry.socket, retry.clientId).catch((error) => {
            if (this.isRoomRefreshCancellation(error)) {
                this.logger.client.debug('[RoomUIManager] Room directory retry ended with its connection', error);
                return;
            }
            this.logger.client.error('[RoomUIManager] Room directory retry failed', error);
        });
    }

    _showError(message) {
        const listElement = document.getElementById('listRooms');
        if (listElement) {
            const paragraph = document.createElement('p');
            paragraph.textContent = message;
            listElement.replaceChildren(paragraph);
        }
    }

    resetDirectoryState(authority) {
        if (this._destroyed) {
            throw new Error('[RoomUIManager] cannot reset a destroyed room directory');
        }
        this._directoryLifetime = {};
        this._roomRefreshGeneration += 1;
        this._pendingRoomRefreshArgs = null;
        this.socket = null;
        this._classificationRefusals = new Map();
        this._settleDirectoryAvailable();
        return this.resetRoomDirectoryState(authority);
    }

    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        this._cancelDirectoryRetry();
        this.logger.client.debug('RoomUIManager.destroy()');
        this._directoryLifetime = {};
        this._roomRefreshGeneration += 1;
        this._pendingRoomRefreshArgs = null;
        this.socket = null;
        this.emit('destroy');
        this.removeAllListeners();
    }
}

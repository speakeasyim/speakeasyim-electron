import { projectPublicProducerAppData } from '../../../../shared/mediaProduceContract.mjs';
// RoomPeerManager.js - Peer lifecycle and communication management
import Logger from '../../Logger.js';
import { updatePeerRoom, clearPeerRoom, getPeerSocket, getPeerUser, isSocketOpen, registerConnectionMediaPeer, unregisterConnectionMediaPeer } from '../peerManager.js';
import { sendSocketMessage, isSocketOutcomeDeliveryAllowed } from '../../socketMessageUtils.js';
import { recordClosedProducer } from '../closedProducerLedger.js';
import { createConsumerTargetGoneError } from './RoomMediaConsumer.js';
import {
    assertExactPeerClosedDTO,
    assertExactRoomPeerDTO,
    assertExactRoomPeerRosterDTO
} from '../../../../shared/roomDtoContract.mjs';

const logger = new Logger('RoomPeerManager');

function freezeJsonValue(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
        return value;
    }
    for (const child of Object.values(value)) {
        freezeJsonValue(child);
    }
    return Object.freeze(value);
}

function cloneFrozenAppData(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Room peer producer appData must be an object');
    }
    const cloned = projectPublicProducerAppData(value);
    if (!cloned || typeof cloned !== 'object' || Array.isArray(cloned)) {
        throw new Error('Room peer producer appData must serialize to an object');
    }
    return freezeJsonValue(cloned);
}

function assertExactPeerEventDto(event, data) {
    if (event === 'roomPeerRoster') {
        assertExactRoomPeerRosterDTO(data, 'Room peer roster event DTO');
    }
    if (event === 'peerClosed') {
        assertExactPeerClosedDTO(data, 'Peer closed event DTO');
    }
}

export class RoomPeerManager {
    constructor(roomCore) {
        this._roomCore = roomCore;
        this._rosterRevision = 0;
        this._committedRosterPeerIds = Object.freeze([]);
        this._rosterPublication = null;
    }

    _buildProducerInfo(peer, producer) {
        const appData = peer.data.producerAppDataMap?.get(producer.id) || producer.appData;
        return {
            id: producer.id,
            kind: producer.kind,
            appData: cloneFrozenAppData(appData)
        };
    }

    _buildPeerInfo(peer) {
        const userData = getPeerUser(peer.id);
        const userId = typeof userData?.id === 'string' ? userData.id : '';

        if (!userId) {
            throw new Error(`Cannot build peer DTO without authenticated userId for peer ${peer.id}`);
        }

        return {
            id: peer.id,
            userId,
            displayName: peer.data.displayName,
            avatarUrl: userData.avatarUrl ?? null,
            avatarVersion: userData.avatarVersion ?? null,
            avatarHash: userData.avatarHash ?? null,
            producers: Array.from(peer.data.producers.values())
                .map((producer) => this._buildProducerInfo(peer, producer))
                .sort((left, right) => left.id.localeCompare(right.id))
        };
    }

    _preflightRosterRevision() {
        if (!Number.isSafeInteger(this._rosterRevision) || this._rosterRevision < 0) {
            throw new Error('Room peer roster revision is invalid');
        }
        if (this._rosterRevision >= Number.MAX_SAFE_INTEGER) {
            throw new Error('Room peer roster revision is exhausted');
        }
        return this._rosterRevision + 1;
    }

    _buildCommittedPeerRoster(peers = this.getJoinedPeers()) {
        return peers
            .map((peer) => this._buildPeerInfo(peer))
            .sort((left, right) => left.id.localeCompare(right.id));
    }

    _commitPeerRoster(peers) {
        const rosterRevision = this._preflightRosterRevision();
        const peerInfos = this._buildCommittedPeerRoster(peers);
        const roster = {
            roomId: this._roomCore.roomId,
            rosterRevision,
            peers: peerInfos
        };
        assertExactRoomPeerRosterDTO(roster, 'Committed room peer roster');
        const commit = Object.freeze({
            ...roster,
            peers: Object.freeze(peerInfos.map((peer) => Object.freeze({
                ...peer,
                producers: Object.freeze(peer.producers.map((producer) => Object.freeze({ ...producer })))
            })))
        });
        this._rosterRevision = commit.rosterRevision;
        this._committedRosterPeerIds = Object.freeze(commit.peers.map((peer) => peer.id));
        return commit;
    }

    _forRosterRecipient(commit, peerId) {
        const roster = {
            roomId: commit.roomId,
            rosterRevision: commit.rosterRevision,
            peers: commit.peers.filter((peer) => peer.id !== peerId)
        };
        assertExactRoomPeerRosterDTO(roster, `Room peer roster for ${peerId}`);
        return roster;
    }

    async _publishPeerRoster(commit, recipients) {
        const outcomes = await Promise.all(recipients.map(async (peer) => {
            if (!peer?.id) {
                return 'skipped';
            }
            try {
                const sent = await this.notifyPeer(peer.id, 'roomPeerRoster', this._forRosterRecipient(commit, peer.id));
                return sent ? 'sent' : 'skipped';
            } catch (error) {
                logger.error(`Failed to publish room peer roster to ${peer.id}: ${error.message}`);
                const socket = getPeerSocket(peer.id);
                if (socket && isSocketOpen(socket)) {
                    try {
                        if (typeof socket.close !== 'function') {
                            throw new Error('Socket close is unavailable');
                        }
                        socket.close(1011, 'Room peer roster delivery failed');
                    } catch (closeError) {
                        logger.error(`Failed to close roster delivery socket for ${peer.id}: ${closeError.message}`);
                        try {
                            if (typeof socket.terminate !== 'function') {
                                throw new Error('Socket terminate is unavailable');
                            }
                            socket.terminate();
                        } catch (terminateError) {
                            logger.error(`Failed to terminate roster delivery socket for ${peer.id}: ${terminateError.message}`);
                        }
                    }
                }
                return 'failed';
            }
        }));
        if (this._rosterPublication === null || commit.rosterRevision > this._rosterPublication.rosterRevision) {
            this._rosterPublication = Object.freeze({
                rosterRevision: commit.rosterRevision,
                sentCount: outcomes.filter((outcome) => outcome === 'sent').length,
                skippedCount: outcomes.filter((outcome) => outcome === 'skipped').length,
                failedCount: outcomes.filter((outcome) => outcome === 'failed').length
            });
        }
    }

    getRosterRevision() {
        return this._rosterRevision;
    }

    getCommittedRosterPeerIds() {
        return this._committedRosterPeerIds;
    }

    getRosterPublication() {
        return this._rosterPublication;
    }

    _getUniquePeerSnapshots(excludePeer) {
        const uniquePeers = new Map();

        for (const joinedPeer of this.getJoinedPeers({ excludePeer })) {
            uniquePeers.set(joinedPeer.id, joinedPeer);
        }

        return Array.from(uniquePeers.values());
    }

    _withRoomId(data) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return data;
        }

        const roomId = this._roomCore.roomId;
        if (typeof data.roomId === 'string' && data.roomId.trim() !== '' && data.roomId !== roomId) {
            throw new Error(`Room-scoped media event roomId mismatch: ${data.roomId} !== ${roomId}`);
        }

        return {
            ...data,
            roomId
        };
    }

    _closeProducerWithFallback(producer, reason = 'peer-close') {
        const finalizer = this._roomCore.getProducerFinalizer(producer.id);
        const failures = [];
        try {
            if (!producer.closed) producer.close();
        } catch (error) {
            failures.push(error);
        }
        if (finalizer) {
            try {
                finalizer(reason);
            } catch (error) {
                if (!failures.includes(error)) failures.push(error);
            }
        } else {
            const attempt = (operation) => {
                try {
                    operation();
                } catch (error) {
                    failures.push(error);
                }
            };
            attempt(() => recordClosedProducer({
                producerId: producer.id,
                roomId: this._roomCore.roomId,
                peerId: producer.appData?.peerId,
                userId: getPeerUser(producer.appData?.peerId)?.id,
                kind: producer.kind
            }));
            attempt(() => this._roomCore.producers.delete(producer.id));
            attempt(() => this._roomCore.producerTransportIds.delete(producer.id));
            for (const peer of this._roomCore.peers.values()) {
                attempt(() => peer.data.producers.delete(producer.id));
                attempt(() => peer.data.producerAppDataMap?.delete(producer.id));
            }
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, `Producer ${producer.id} peer cleanup failed`, {
                cause: failures[0]
            });
        }
    }

    _collectOrphanedResources(peerId) {
        const orphanedProducerIds = new Set();
        const producersToClose = [];

        for (const [producerId, producer] of this._roomCore.producers.entries()) {
            if (producer.appData?.peerId !== peerId) {
                continue;
            }

            orphanedProducerIds.add(producerId);
            producersToClose.push({ id: producerId, producer });
        }

        const consumersToClose = [];

        for (const [consumerId, consumer] of this._roomCore.consumers.entries()) {
            if (
                consumer.appData?.peerId === peerId ||
                (consumer.producerId && orphanedProducerIds.has(consumer.producerId))
            ) {
                consumersToClose.push({ id: consumerId, consumer });
            }
        }

        return { producersToClose, consumersToClose };
    }
    
    _createPeer(peerId, isGhost, socket) {
        if (typeof peerId !== 'string' || peerId.trim() !== peerId || peerId.length === 0) {
            throw new Error('RoomPeerManager requires canonical peerId');
        }
        if (this._roomCore.peers.has(peerId)) {
            const error = new Error(`Peer ${peerId} already exists`);
            error.code = 'ROOM_JOIN_PEER_ALREADY_EXISTS';
            throw error;
        }
        if (!isGhost) {
            const participantReservations = Array.from(this._roomCore.peers.values())
                .filter((entry) => entry?.data?.isGhost !== true)
                .length;
            if (participantReservations >= this._roomCore.maxParticipants) {
                const error = new Error(`Room participant capacity reached: ${this._roomCore.maxParticipants}`);
                error.code = 'ROOM_JOIN_CAPACITY_REACHED';
                throw error;
            }
        }
        const peer = {
            id: peerId,
            data: {
                isGhost,
                consume: false,
                joined: false,
                joinPrepared: false,
                reservedAtMonotonicMs: performance.now(),
                displayName: undefined,
                rtpCapabilities: undefined,
                transports: new Map(),
                producers: new Map(),
                consumers: new Map()
            }
        };
        this._roomCore.broadcasters.set(peerId, peer);
        this._roomCore.peers.set(peerId, peer);
        registerConnectionMediaPeer(socket, this._roomCore.roomId, peer);
        logger.debug(`Created peer ${peerId}`);
        return peer;
    }

    async createPeer(peerId) {
        return this._createPeer(peerId, false, getPeerSocket(peerId));
    }

    async createGhostPeer(peerId, socket) {
        return this._createPeer(peerId, true, socket);
    }
    
    fencePeer(peer) {
        peer.retiring = true;
        const failures = [];
        const retirement = {
            peer, failures,
            wasJoined: peer.data.joined === true && peer.data.isGhost !== true,
            closedConsumerCount: peer.data.consumers.size,
            closedProducerCount: peer.data.producers.size
        };
        try {
            for (const producer of Array.from(peer.data.producers.values())) {
                try {
                    logger.debug(`Closing producer ${producer.id}`);
                    this._closeProducerWithFallback(producer);
                } catch (error) {
                    failures.push(error);
                }
            }

            for (const consumer of Array.from(peer.data.consumers.values())) {
                try {
                    if (consumer.appData?.statsInterval) {
                        clearInterval(consumer.appData.statsInterval);
                    }
                    if (!consumer.closed) {
                        consumer.close();
                    }
                } catch (error) {
                    failures.push(error);
                }
            }

        } finally {
            try { this.fencePeerTransports(peer); } catch (error) { failures.push(error); }
        }
        return retirement;
    }

    async closePeer(peerId, retirement = null) {
        logger.debug(`Closing peer ${peerId} in room ${this._roomCore.roomId}`);
        const peer = retirement ? retirement.peer : this._roomCore.peers.get(peerId);
        const local = retirement ?? (peer ? this.fencePeer(peer) : null);
        const failures = local ? [...local.failures] : [];

        if (peer) {
            let committedRoster = null;
            if (this._roomCore.peers.get(peerId) === peer) {
                clearPeerRoom(peerId, this._roomCore.roomId);
                this._roomCore.broadcasters.delete(peerId);
                this._roomCore.peers.delete(peerId);
                if (local.wasJoined) {
                    try {
                        committedRoster = this._commitPeerRoster(this.getJoinedPeers());
                    } catch (error) {
                        failures.push(error);
                    }
                }
            }

            try {
                await this.retirePeerTransports(peer);
            } catch (error) {
                failures.push(error);
            }

            if (committedRoster) {
                try { await this._publishPeerRoster(committedRoster, this.getJoinedPeers()); } catch (error) { failures.push(error); }
            }
        } else {
            logger.warn(`Peer ${peerId} not found, checking global maps for orphaned resources`);
            const { producersToClose, consumersToClose } = this._collectOrphanedResources(peerId);

            for (const { producer } of producersToClose) {
                try {
                    this._closeProducerWithFallback(producer);
                } catch (error) {
                    failures.push(error);
                }
            }

            for (const { consumer } of consumersToClose) {
                try {
                    if (consumer.appData?.statsInterval) {
                        clearInterval(consumer.appData.statsInterval);
                    }
                    if (!consumer.closed) {
                        consumer.close();
                    }
                } catch (error) {
                    failures.push(error);
                }
            }

            if (producersToClose.length > 0 || consumersToClose.length > 0) {
                logger.debug(`Cleaned up ${producersToClose.length} orphaned producers and ${consumersToClose.length} orphaned consumers for peer ${peerId}`);
            }
        }

        if (failures.length > 0) {
            throw new AggregateError(failures, `Failed to close peer ${peerId}`);
        }
        if (peer) unregisterConnectionMediaPeer(peer);
    }
    
    prepareRoomJoin(peerId, displayName, rtpCapabilities) {
        const normalizedDisplayName = typeof displayName === 'string' ? displayName.trim() : '';
        if (!normalizedDisplayName) {
            throw new Error(`joinRoom requires a non-empty displayName for peer ${peerId}`);
        }

        const peer = this._roomCore.peers.get(peerId);
        if (!peer) {
            const error = new Error(`Room join requires participant reservation for peer ${peerId}`);
            error.code = 'ROOM_JOIN_PEER_RESERVATION_REQUIRED';
            throw error;
        }
        if (peer.data.isGhost === true) {
            const error = new Error(`Ghost peer ${peerId} cannot join as a participant`);
            error.code = 'ROOM_JOIN_GHOST_PARTICIPANT_FORBIDDEN';
            throw error;
        }

        if (peer.data.joined || peer.data.joinPrepared) throw new Error('Peer join already started');

        const joiningPeer = {
            ...peer,
            data: {
                ...peer.data,
                displayName: normalizedDisplayName,
                rtpCapabilities
            }
        };
        const newPeerInfo = this._buildPeerInfo(joiningPeer);
        assertExactRoomPeerDTO(newPeerInfo, 'joining peer');

        // Record the peers admitted to the local room view.
        logger.debug(
            `Join snapshot for peer ${peerId} in room ${this._roomCore.roomId}: ` +
            `roomPeerCount=${this._roomCore.peers.size} ` +
            `snapshotPeerIds=${JSON.stringify(this._getUniquePeerSnapshots(peer).map((entry) => entry.id))}`
        );

        const participantReservations = Array.from(this._roomCore.peers.values())
            .filter((entry) => entry?.data?.isGhost !== true)
            .length;
        if (participantReservations > this._roomCore.maxParticipants) {
            const error = new Error(`Room participant reservation invariant exceeded: ${this._roomCore.maxParticipants}`);
            error.code = 'ROOM_JOIN_CAPACITY_INVARIANT_FAILED';
            throw error;
        }
        peer.data.displayName = normalizedDisplayName;
        peer.data.rtpCapabilities = rtpCapabilities;
        peer.data.consume = true;
        peer.data.joinPrepared = true;
        return peer;
    }

    async commitRoomJoin(peerId) {
        const peer = this._roomCore.peers.get(peerId);
        if (!peer) {
            const error = new Error(`Room join requires participant reservation for peer ${peerId}`);
            error.code = 'ROOM_JOIN_PEER_RESERVATION_REQUIRED';
            throw error;
        }
        if (peer.data.isGhost === true || peer.data.joined === true || peer.data.joinPrepared !== true) {
            throw new Error(`Room join commit requires a prepared participant peer ${peerId}`);
        }
        if (peer.retiring === true) return null;
        const committedRoster = this._commitPeerRoster([...this.getJoinedPeers(), peer]);
        peer.data.joined = true;
        peer.data.joinPrepared = false;
        updatePeerRoom(peerId, this._roomCore.roomId);
        const otherPeers = this.getJoinedPeers({ excludePeer: peer });
        await this._publishPeerRoster(committedRoster, otherPeers);
        const joiningRoster = this._forRosterRecipient(committedRoster, peerId);

        return {
            peer,
            peerInfos: joiningRoster.peers,
            rosterRevision: joiningRoster.rosterRevision
        };
    }
    
    async requestToPeer(peerId, event, data) {
        const socket = getPeerSocket(peerId);
        if (socket) {
            try {
                const dto = this._withRoomId(data);
                assertExactPeerEventDto(event, dto);
                await sendSocketMessage(socket, {event, data: dto});
            } catch (error) {
                const rejectedBeforeSend = error.code === 'SOCKET_NOT_OPEN' || error.code === 'SOCKET_BACKPRESSURE_LIMIT';
                const failedSendWithCause = error.code === 'SOCKET_SEND_FAILED' && Object.hasOwn(error, 'cause');
                const retiredRecipient = event === 'newConsumer'
                    && typeof socket.id === 'string' && socket.id.length > 0
                    && error.socketId === socket.id && socket.readyState !== 1
                    && (rejectedBeforeSend || failedSendWithCause);
                if (retiredRecipient) {
                    logger.debug('Consumer delivery refused after recipient retirement', { socketId: socket.id });
                    throw createConsumerTargetGoneError(error);
                }
                logger.error(`Error sending socket message: ${error}`);
                throw error;
            }
        } else {
            logger.warn(`No socket found for peer ${peerId} for request: ${event}`);
        }
    }

    async notifyPeer(peerId, event, data) {
        // Add null safety for peerId
        if (!peerId) {
            logger.warn(`Cannot notify peer: peerId is null for event: ${event}`);
            return false;
        }

        // Skip notifications for ghost peers
        if (peerId.startsWith('ghost_')) {
            return false;
        }

        const socket = getPeerSocket(peerId);
        if (isSocketOutcomeDeliveryAllowed(socket)) {
            try {
                const dto = this._withRoomId(data);
                assertExactPeerEventDto(event, dto);
                await sendSocketMessage(socket, {event, data: dto});
            } catch (error) {
                logger.error(`Error sending socket message: ${error}`);
                throw error;
            }
            return true;
        }
        logger.debug(`No open socket found for peer ${peerId} for notify: ${event}`);
        return false;
    }
    
    getJoinedPeers({ excludePeer = undefined } = {}) {
        return Array.from(this._roomCore.peers.values()).filter(
            (peer) => peer && peer.id && peer.retiring !== true && peer.data && peer.data.joined && peer !== excludePeer &&
                      peer.data.isGhost !== true
        );
    }

    getConsumerTargetPeers({ excludePeer = undefined } = {}) {
        return Array.from(this._roomCore.peers.values()).filter(
            (peer) => peer && peer.id && peer.retiring !== true && peer.data &&
                      (peer.data.joined === true || peer.data.joinPrepared === true) &&
                      Array.from(peer.data.transports.values()).some((transport) => (
                          transport.closed !== true && transport.appData?.consuming === true
                      )) &&
                      peer !== excludePeer && peer.data.isGhost !== true
        );
    }
    
}

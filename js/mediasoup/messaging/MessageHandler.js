import { EventEmitter } from '../core/EventEmitter.js';
import { claimOwnerFailureReport } from '../../client-v2/shared/createOwnerScope.js';
import { assertExactConsumerRelationStateDTO, assertExactRoomPeerRosterDTO } from '../../../shared/roomDtoContract.mjs';

function resolveProducerPeerName(appData, peerId) {
    if (appData?.producerDisplayName) {
        return appData.producerDisplayName;
    }
    if (appData?.peerDisplayName) {
        return appData.peerDisplayName;
    }
    return peerId;
}

export class MessageHandler extends EventEmitter {
    constructor(dependencies) {
        super();
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('MessageHandler requires a dependencies object');
        }
        if (typeof dependencies.updateRoom !== 'function') {
            throw new Error('MessageHandler requires an updateRoom function dependency');
        }
        if (typeof dependencies.getRoomData !== 'function') {
            throw new Error('MessageHandler requires a getRoomData function dependency');
        }
        if (typeof dependencies.updateDiagnosticsPanel !== 'function') {
            throw new Error('MessageHandler requires an updateDiagnosticsPanel function dependency');
        }
        if (!dependencies.multiRoomManager) {
            throw new Error('MessageHandler requires a multiRoomManager dependency');
        }
        if (typeof dependencies.getScreenWatchManager !== 'function') {
            throw new Error('MessageHandler requires a getScreenWatchManager function dependency');
        }
        if (typeof dependencies.dispatchClientEvent !== 'function') {
            throw new Error('MessageHandler requires a dispatchClientEvent function dependency');
        }

        this.logger = dependencies.logger;
        this.socket = dependencies.socket;
        this.stateManager = dependencies.stateManager;
        this.transportManager = dependencies.transportManager;
        this.audioConsumer = dependencies.audioConsumer;
        this.videoConsumer = dependencies.videoConsumer;
        this.updateRoom = dependencies.updateRoom;
        this.getRoomData = dependencies.getRoomData;
        this.updateDiagnosticsPanel = dependencies.updateDiagnosticsPanel;
        this.multiRoomManager = dependencies.multiRoomManager;
        this.getScreenWatchManager = dependencies.getScreenWatchManager;
        this.dispatchClientEvent = dependencies.dispatchClientEvent;
        if (typeof dependencies.retireProducerFromServer !== 'function') {
            throw new Error('MessageHandler requires a retireProducerFromServer function dependency');
        }
        this.retireProducerFromServer = dependencies.retireProducerFromServer;
        this._pendingProducersByPeerId = new Map();
        this._consumerRelationStates = new Map();
        this._roomPeerRosterPhase = 'idle';
        this._appliedRosterRevision = null;
        this._appliedRosterCanonicalBody = null;
        this._deferredRoomPeerRoster = null;
        this._closedPeerIds = new Set();
        this._closedProducerIds = new Set();
        this._roomPeerRosterAppliedCount = 0;
        this._roomPeerRosterDeferredCount = 0;
        this._roomPeerRosterIgnoredStaleCount = 0;
        this._roomPeerRosterIgnoredEqualCount = 0;
        this._roomPeerRosterAddedPeerCount = 0;
        this._roomPeerRosterRemovedPeerCount = 0;
        this._roomPeerRosterQueuedProducerCount = 0;
        this._roomPeerRosterClosedProducerCount = 0;
        
        // Message handlers map
        this._handlers = new Map();
        this._setupHandlers();
    }

    _summarizeAppDataForLog(appData) {
        return {
            producerType: appData?.producerType || null,
            isScreenShare: appData?.share === true,
            appDataKeyCount: appData && typeof appData === 'object' ? Object.keys(appData).length : 0
        };
    }

    _summarizeWatcherUpdateForLog(data) {
        return {
            hasProducerId: Boolean(data?.producerId),
            hasWatcherUserId: Boolean(data?.watcherUserId || data?.watcher?.userId),
            totalWatchers: typeof data?.totalWatchers === 'number' ? data.totalWatchers : null,
            sequence: data?.sequence ?? null,
            reason: data?.reason || null,
            change: data?.change || null,
            eventType: data?.eventType || null
        };
    }

    _setupHandlers() {
        this._handlers.set('newConsumer', this._handleNewConsumer.bind(this));
        this._handlers.set('producerScore', this._handleProducerScore.bind(this));
        this._handlers.set('consumerRelationState', this._handleConsumerRelationState.bind(this));
        this._handlers.set('newProducer', this._handleNewProducer.bind(this));
        this._handlers.set('roomPeerRoster', async (data) => {
            this.applyRoomPeerRoster(data, { source: 'push' });
        });
        this._handlers.set('consumerClosed', this._handleConsumerClosed.bind(this));
        this._handlers.set('consumerPaused', this._handleConsumerPaused.bind(this));
        this._handlers.set('consumerResumed', this._handleConsumerResumed.bind(this));
        this._handlers.set('consumerLayersChanged', this._handleConsumerLayersChanged.bind(this));
        this._handlers.set('consumerScore', this._handleConsumerScore.bind(this));
        this._handlers.set('producerKeyframeRequested', this._handleProducerKeyframeRequested.bind(this));
        this._handlers.set('producerClosed', this._handleProducerClosed.bind(this));
        this._handlers.set('serverMediaStats', this._handleServerMediaStats.bind(this));
        this._handlers.set('serverDiagnostics', this._handleServerDiagnostics.bind(this));
        this._handlers.set('screenShareWatcherRoster', this._handleScreenShareWatcherRoster.bind(this));
        this._handlers.set('screenShareWatcherDelta', this._handleScreenShareWatcherDelta.bind(this));
        this._handlers.set('screenShareWatcherLifecycle', this._handleScreenShareWatcherLifecycle.bind(this));
        this._handlers.set('transportClosed', this._handleTransportClosed.bind(this));
        // transient speaking-state broadcast; consumers toggle CSS state
        // directly, no room re-render.
        this._handlers.set('voiceSpeakingState', async (data) => {
            this.emit('voiceSpeakingState', {
                speakingPeerIds: Array.isArray(data?.speakingPeerIds)
                    ? data.speakingPeerIds.map((peerId) => String(peerId))
                    : []
            });
        });
        // No-op handlers for informational server events used by web client flow
        this._handlers.set('createdPeer', async () => {
            this.logger.client.debug('Server acknowledged peer creation');
        });
    }

    async handleEvent(eventName, data) {
        const normalizedEventName = typeof eventName === 'string' ? eventName.trim() : '';
        if (!normalizedEventName) {
            throw new Error('[MessageHandler] handleEvent requires a non-empty eventName');
        }

        const handler = this._handlers.get(normalizedEventName);
        if (handler) {
            return await handler(data);
        } else {
            this.logger.client.debug('Unknown or unhandled event from server', {
                event: normalizedEventName,
                hasData: data !== undefined
            });
            this.emit('unknownMessage', { event: normalizedEventName, data });
        }
    }

    beginRoomPeerRosterJoin() {
        if (this._roomPeerRosterPhase !== 'idle') {
            throw new Error('[MessageHandler] Room peer roster phase must be idle before join');
        }
        this._roomPeerRosterPhase = 'awaiting-join-response';
    }

    resetRoomPeerRosterJoin() {
        this._roomPeerRosterPhase = 'idle';
        this._appliedRosterRevision = null;
        this._appliedRosterCanonicalBody = null;
        this._deferredRoomPeerRoster = null;
        this._pendingProducersByPeerId.clear();
        this._consumerRelationStates.clear();
        this._closedPeerIds.clear();
        this._closedProducerIds.clear();
    }

    _canonicalRoomPeerRosterBody(roster) {
        return JSON.stringify({ roomId: roster.roomId, peers: roster.peers });
    }

    _validateRoomPeerRoster(roster) {
        assertExactRoomPeerRosterDTO(roster, 'MessageHandler room peer roster');
        const activeRoomId = (this.stateManager.roomId || '');
        if (!activeRoomId || roster.roomId !== activeRoomId) {
            throw new Error('[MessageHandler] Room peer roster does not match the active room');
        }
        const selfPeerId = (this.stateManager.peerId || '');
        if (!selfPeerId) {
            throw new Error('[MessageHandler] Room peer roster requires an active self peer');
        }
        if (roster.peers.some((peer) => peer.id === selfPeerId)) {
            throw new Error('[MessageHandler] Room peer roster must exclude self');
        }
        return this._canonicalRoomPeerRosterBody(roster);
    }

    _mergeRosterPeer(peer) {
        const currentPeer = this.stateManager.getPeer(peer.id);
        const producersById = new Map();
        const candidates = [
            ...(Array.isArray(peer.producers) ? peer.producers : []),
            ...(Array.isArray(currentPeer?.producers) ? currentPeer.producers : []),
            ...(this._pendingProducersByPeerId.get(peer.id) || [])
        ];
        for (const producer of candidates) {
            if (!this._closedProducerIds.has(producer.id)) {
                producersById.set(producer.id, producer);
            }
        }
        this._pendingProducersByPeerId.delete(peer.id);
        return {
            ...peer,
            mediaDeliveryFailures: Array.from(this._consumerRelationStates.values()).filter(state => state.peerId === peer.id),
            producers: Array.from(producersById.values()).sort((left, right) => left.id.localeCompare(right.id))
        };
    }

    _cleanupRemovedRosterPeer(peer) {
        this._pendingProducersByPeerId.delete(peer.id);
        for (const [id, state] of this._consumerRelationStates) if (state.peerId === peer.id) this._consumerRelationStates.delete(id);
        for (const manager of this._getConsumerManagers()) {
            manager.clearPendingForPeer?.(peer.id);
        }
        this.audioConsumer.closePeerPlayback(peer.id);
        for (const producer of Array.isArray(peer.producers) ? peer.producers : []) {
            if (producer.kind === 'video') {
                this._cleanupClosedProducerMedia(producer.id, producer.appData || null, 'roomPeerRoster');
                this._removeClosedProducerActionButtons(producer.id, 'roomPeerRoster');
            }
        }
    }

    _installRoomPeerRoster(roster, canonicalBody, { emitLifecycle }) {
        const selfPeerId = (this.stateManager.peerId);
        const nextPeerIds = new Set(roster.peers.map((peer) => peer.id));
        const removedPeers = Array.from(this.stateManager.peers.values()).filter((peer) => (
            peer.id !== selfPeerId && !nextPeerIds.has(peer.id)
        )).sort((left, right) => left.id.localeCompare(right.id));
        const addedPeers = roster.peers.filter((peer) => !this.stateManager.getPeer(peer.id));

        for (const peer of removedPeers) {
            if (emitLifecycle) {
                this._closedPeerIds.add(peer.id);
            }
            this._cleanupRemovedRosterPeer(peer);
            this.stateManager.removePeer(peer.id);
        }
        for (const peer of roster.peers) {
            this._closedPeerIds.delete(peer.id);
            this.stateManager.addPeer(this._mergeRosterPeer(peer));
        }

        this._appliedRosterRevision = roster.rosterRevision;
        this._appliedRosterCanonicalBody = canonicalBody;
        this._roomPeerRosterAppliedCount += 1;
        this._roomPeerRosterAddedPeerCount += addedPeers.length;
        this._roomPeerRosterRemovedPeerCount += removedPeers.length;
        this._updateRoomUI('roomPeerRoster');

        if (emitLifecycle) {
            for (const peer of removedPeers) {
                this.emit('peerClosed', { peerId: peer.id });
            }
            for (const peer of addedPeers) {
                this.emit('newPeer', this.stateManager.getPeer(peer.id));
            }
        }
    }

    applyRoomPeerRoster(roster, options = {}) {
        const source = options?.source;
        if (source !== 'join-response' && source !== 'push') {
            throw new Error('[MessageHandler] Room peer roster source is invalid');
        }
        const canonicalBody = this._validateRoomPeerRoster(roster);

        if (source === 'push' && this._roomPeerRosterPhase === 'awaiting-join-response') {
            const deferred = this._deferredRoomPeerRoster;
            if (!deferred || roster.rosterRevision > deferred.roster.rosterRevision) {
                this._deferredRoomPeerRoster = { roster, canonicalBody };
                this._roomPeerRosterDeferredCount += 1;
                return;
            }
            if (roster.rosterRevision < deferred.roster.rosterRevision) {
                this._roomPeerRosterIgnoredStaleCount += 1;
                return;
            }
            if (canonicalBody !== deferred.canonicalBody) {
                throw new Error('[MessageHandler] Equal deferred roster revision has conflicting body');
            }
            this._roomPeerRosterIgnoredEqualCount += 1;
            return;
        }

        if (source === 'join-response') {
            if (this._roomPeerRosterPhase !== 'awaiting-join-response') {
                throw new Error('[MessageHandler] Join response roster arrived outside the awaiting phase');
            }
            this._installRoomPeerRoster(roster, canonicalBody, { emitLifecycle: false });
            this._roomPeerRosterPhase = 'active';
            const deferred = this._deferredRoomPeerRoster;
            this._deferredRoomPeerRoster = null;
            if (deferred) {
                this.applyRoomPeerRoster(deferred.roster, { source: 'push' });
            }
            return;
        }

        if (this._roomPeerRosterPhase !== 'active') {
            throw new Error('[MessageHandler] Room peer roster push arrived outside an active join');
        }
        if (roster.rosterRevision < this._appliedRosterRevision) {
            this._roomPeerRosterIgnoredStaleCount += 1;
            return;
        }
        if (roster.rosterRevision === this._appliedRosterRevision) {
            if (canonicalBody !== this._appliedRosterCanonicalBody) {
                throw new Error('[MessageHandler] Equal applied roster revision has conflicting body');
            }
            this._roomPeerRosterIgnoredEqualCount += 1;
            return;
        }
        this._installRoomPeerRoster(roster, canonicalBody, { emitLifecycle: true });
    }

    _updateRoomUI(reason) {
        const roomData = this.getRoomData();
        if (!roomData || !roomData.roomId) {
            throw new Error(`[MessageHandler] Invalid room data while handling ${reason}`);
        }
        this.updateRoom(roomData, this.stateManager.peers);
        return roomData;
    }

    _findProducerAppData(producerId) {
        for (const peer of this.stateManager.peers.values()) {
            const producer = Array.isArray(peer.producers)
                ? peer.producers.find((candidate) => candidate.id === producerId)
                : null;
            if (producer) {
                return producer.appData || null;
            }
        }

        return null;
    }

    _createProducerDescriptor(data) {
        const { id, kind, appData } = data || {};
        if (!id || !kind || !appData) {
            throw new Error('[MessageHandler] newProducer requires id, kind, and appData');
        }
        return { id, kind, appData };
    }

    _appendProducerToPeer(peer, producer) {
        const existingProducers = Array.isArray(peer?.producers) ? peer.producers : [];
        if (existingProducers.some((candidate) => candidate?.id === producer.id)) {
            return { peer, added: false };
        }

        return {
            peer: {
                ...peer,
                producers: existingProducers.concat(producer)
            },
            added: true
        };
    }

    _queuePendingProducer(peerId, producer) {
        const normalizedPeerId = (peerId || '');
        if (!normalizedPeerId) {
            throw new Error('[MessageHandler] Cannot queue producer without peerId');
        }
        const pending = this._pendingProducersByPeerId.get(normalizedPeerId) || [];
        if (!pending.some((candidate) => candidate?.id === producer.id)) {
            pending.push(producer);
            this._pendingProducersByPeerId.set(normalizedPeerId, pending);
        }
        return pending.length;
    }

    _cleanupClosedProducerMedia(producerId, producerAppData, reason) {
        const isScreenShareProducer = producerAppData?.share === true;
        const screenWatchManager = this.getScreenWatchManager();

        if (screenWatchManager?.isWatching?.(producerId)) {
            void screenWatchManager.stopWatchingScreenShare(producerId).catch((error) => {
                if (claimOwnerFailureReport(error)) this.logger.client.error(`[${reason}] Error stopping watched screen share:`, error);
            });
        } else if (!isScreenShareProducer && this.videoConsumer?.handleProducerClosed) {
            this.videoConsumer.handleProducerClosed(producerId);
        }
    }

    _removeClosedProducerFromPeerState(producerId, reason) {
        let producerFound = false;
        for (const peer of this.stateManager.peers.values()) {
            if (!Array.isArray(peer.producers)) {
                continue;
            }

            const producerIndex = peer.producers.findIndex((producer) => producer.id === producerId);
            if (producerIndex === -1) {
                continue;
            }

            peer.producers.splice(producerIndex, 1);
            producerFound = true;
            this.logger.client.debug(`[${reason}] Removed producer from peer`, {
                remainingProducerCount: peer.producers.length
            });
            break;
        }

        if (!producerFound) {
            this.logger.client.debug(`[${reason}] Producer was already absent from peer producer state`, {
                peerCount: this.stateManager.peers.size
            });
        }
    }

    _removeClosedProducerActionButtons(producerId, reason) {
        const actionButtons = document.querySelectorAll('.watch-share-button, .watch-webcam-button');
        let staleButtonCount = 0;
        actionButtons.forEach((button) => {
            if (button?.dataset?.producerId !== producerId) {
                return;
            }
            staleButtonCount += 1;
            button.remove();
        });

        if (staleButtonCount > 0) {
            this.logger.client.debug(`[${reason}] Removed stale producer action buttons`, {
                producerId,
                staleButtonCount
            });
        }
    }

    _cleanupClosedProducer(producerId, reason) {
        const normalizedProducerId = (producerId ?? '');
        if (!normalizedProducerId) {
            throw new Error(`[MessageHandler] ${reason} requires producerId`);
        }

        this._consumerRelationStates.delete(normalizedProducerId);
        for (const peer of this.stateManager.peers.values()) {
            if (peer.mediaDeliveryFailures) peer.mediaDeliveryFailures = peer.mediaDeliveryFailures.filter(state => state.producerId !== normalizedProducerId);
        }
        const producerAppData = this._findProducerAppData(normalizedProducerId);
        this._cleanupClosedProducerMedia(normalizedProducerId, producerAppData, reason);
        this._removeClosedProducerFromPeerState(normalizedProducerId, reason);
        this._updateRoomUI(reason);
        this.logger.client.debug(`[${reason}] Room UI refreshed`);
        this._removeClosedProducerActionButtons(normalizedProducerId, reason);
        this.emit('producerClosed', { producerId: normalizedProducerId });
    }

    _closeLocalConsumer(consumerId, consumer) {
        const normalizedConsumerId = (consumerId ?? '');
        if (!normalizedConsumerId) {
            throw new Error('[MessageHandler] consumerClosed requires consumerId');
        }


        const consumerManager = consumer?.kind === 'audio'
            ? this.audioConsumer
            : consumer?.kind === 'video'
                ? this.videoConsumer
                : null;

        if (consumerManager?.getConsumer?.(normalizedConsumerId)) {
            consumerManager.closeConsumer(normalizedConsumerId);
            return;
        }

        consumer.close();
        this.stateManager.removeConsumer(normalizedConsumerId);
    }

    async _handleNewConsumer(data) {
        const {
            peerId,
            userId,
            producerId,
            targetProducerId,
            ghostPeerId,
            id,
            kind,
            rtpParameters,
            type,
            availableVideoLayers,
            appData,
            producerPaused,
            roomId
        } = data;

        this.logger.client.debug('[MessageHandler] Received new consumer', {
            kind,
            type,
            producerPaused: Boolean(producerPaused),
            hasPeerId: Boolean(peerId),
            hasUserId: Boolean(userId),
            hasProducerId: Boolean(producerId),
            hasTargetProducerId: Boolean(targetProducerId),
            hasGhostPeerId: Boolean(ghostPeerId),
            hasConsumerId: Boolean(id),
            hasRoomId: Boolean(roomId),
            producerType: appData?.producerType || null,
            isScreenShare: appData?.share === true
        });

        // Check if this is a ghost peer consumer (cross-room screen viewing)
        const currentRoomId = this.stateManager.roomId;
        let isGhostConsumer = false;
        let targetRoomId = null;
        const multiRoomManager = this.multiRoomManager;

        // Prefer producer-keyed routing when the server provides targetProducerId.
        if (targetProducerId && typeof multiRoomManager?.findWatchedScreenRoomIdByProducerId === 'function') {
            targetRoomId = multiRoomManager.findWatchedScreenRoomIdByProducerId(targetProducerId);
            isGhostConsumer = Boolean(targetRoomId);
        }

        // Fallback: explicit roomId different from current room.
        if (!isGhostConsumer && roomId && roomId !== currentRoomId) {
            isGhostConsumer = true;
            targetRoomId = roomId;
        }
        
        if (isGhostConsumer && targetRoomId) {
            this.logger.client.info('[MessageHandler] Detected ghost consumer, forwarding to MultiRoomManager', {
                kind,
                hasTargetRoomId: Boolean(targetRoomId),
                hasCurrentRoomId: Boolean(currentRoomId),
                hasPeerId: Boolean(peerId),
                hasProducerId: Boolean(producerId),
                hasTargetProducerId: Boolean(targetProducerId),
                producerType: appData?.producerType || null
            });

            // This is a ghost peer consumer - forward to MultiRoomManager
            if (multiRoomManager) {
                return await multiRoomManager.handleGhostConsumer(targetRoomId, {
                    id,
                    producerId,
                    targetProducerId: targetProducerId || producerId,
                    ghostPeerId: ghostPeerId || null,
                    kind,
                    rtpParameters,
                    type,
                    availableVideoLayers,
                    appData,
                    producerPaused,
                    peerId, // Include peer ID for better context
                    userId, // Include stable user ID for volume settings
                    producerPeerName: resolveProducerPeerName(appData, peerId)
                });
            } else {
                this.logger.client.error('[MessageHandler] MultiRoomManager not available for ghost consumer');
                return;
            }
        }

        // Handle regular consumers for the current room
        this.logger.client.debug('[MessageHandler] Processing regular consumer for current room');
        const isScreenShareConsumer = appData?.share === true;

        if (isScreenShareConsumer) {
            this.logger.client.debug(
                '[MessageHandler] Ignoring room-scoped screen-share consumer; watched shares use the app-scoped watch session'
            );
            return null;
        }
        
        if (kind === 'audio') {
            return await this.audioConsumer.handleNewAudioConsumer(data);
        } else if (kind === 'video') {
            return await this.videoConsumer.handleNewVideoConsumer(data);
        }

        this.logger.client.warn('[MessageHandler] Unknown consumer kind or configuration:', {
            kind,
            ...this._summarizeAppDataForLog(appData)
        });
    }

    async _handleProducerScore(data) {
        const { producerId, score } = data;
        this.logger.client.debug('Producer score update', {
            score,
            hasProducerId: Boolean(producerId)
        });
        this.emit('producerScore', { producerId, score });
    }

    async _handleConsumerRelationState(data) {
        assertExactConsumerRelationStateDTO(data);
        if (data.roomId !== this.stateManager.roomId || this._closedProducerIds.has(data.producerId) || this._closedPeerIds.has(data.peerId)) return;
        if (data.state === 'ready') this._consumerRelationStates.delete(data.producerId);
        else this._consumerRelationStates.set(data.producerId, data);
        const peer = this.stateManager.getPeer(data.peerId);
        if (peer) {
            this.stateManager.updatePeer(data.peerId, { ...peer, mediaDeliveryFailures: Array.from(this._consumerRelationStates.values()).filter(state => state.peerId === data.peerId) });
            this._updateRoomUI('consumerRelationState');
        }
        this.emit('consumerRelationState', data);
    }

    async _handleNewProducer(data) {
        const { peerId, id, kind, appData } = data;
        const producer = this._createProducerDescriptor(data);
        this.logger.client.debug('[MessageHandler] Received newProducer event', {
            kind,
            hasPeerId: Boolean(peerId),
            hasProducerId: Boolean(id),
            producerType: appData?.producerType || null,
            isScreenShare: appData?.share === true
        });
        
        // Update peer state
        const peer = this.stateManager.getPeer(peerId);
        if (peer) {
            const updated = this._appendProducerToPeer(peer, producer);
            this.stateManager.updatePeer(peerId, updated.peer);
            
            this.logger.client.debug('Updated peer producer set', {
                producerCount: Array.isArray(updated.peer.producers) ? updated.peer.producers.length : 0,
                added: updated.added
            });

            this._updateRoomUI('newProducer');
        } else {
            if (this._closedPeerIds.has((peerId || ''))) {
                this.logger.client.debug('Ignored newProducer for a peer already removed by the authoritative roster', {
                    peerId,
                    producerId: id
                });
                return;
            }
            const pendingProducerCount = this._queuePendingProducer(peerId, producer);
            this._roomPeerRosterQueuedProducerCount += 1;
            this.logger.client.debug('Received newProducer event before peer state; queued producer for peer', {
                peerId,
                producerId: id,
                pendingProducerCount
            });
        }

        this.emit('newProducer', { peerId, id, kind, appData });
    }

    async _handleConsumerClosed(data) {
        const { consumerId, targetProducerId, peerId } = data;
        const consumer = this.stateManager.getConsumer(consumerId);

        if (!consumer) {
            // Check ghost rooms in MultiRoomManager before marking as pending
            const multiRoomManager = this.multiRoomManager;
            if (multiRoomManager) {
                if (targetProducerId && typeof multiRoomManager.findWatchedScreenRoomIdByProducerId === 'function') {
                    const roomId = multiRoomManager.findWatchedScreenRoomIdByProducerId(targetProducerId);
                    if (roomId) {
                        this.logger.client.debug('Ghost consumer closed via target producer reference');
                        await multiRoomManager.handleGhostConsumerClosed(
                            roomId,
                            consumerId,
                            'consumerClosed event',
                            targetProducerId
                        );
                        return;
                    }
                }

                const matchedGhostRoom = typeof multiRoomManager.findWatchedScreenRoomByConsumerId === 'function'
                    ? multiRoomManager.findWatchedScreenRoomByConsumerId(consumerId)
                    : null;
                if (matchedGhostRoom?.roomId) {
                    this.logger.client.debug('Ghost consumer closed via consumerClosed event');
                    await multiRoomManager.handleGhostConsumerClosed(
                        matchedGhostRoom.roomId,
                        consumerId,
                        'consumerClosed event',
                        targetProducerId || null
                    );
                    return;
                }
            }

            if (!consumerId) {
                this.logger.client.error('consumerClosed event missing consumerId', data);
                return;
            }

            // Consumer may still be mid-creation; mark it for deferred close.
            this.logger.client.debug('Consumer close arrived before local creation completed', {
                consumerId,
                hasTargetProducerId: Boolean(targetProducerId)
            });
            const consumerManagers = [this.audioConsumer, this.videoConsumer].filter(Boolean);
            for (const mgr of consumerManagers) {
                if (mgr.markPendingClose) {
                    mgr.markPendingClose(consumerId, peerId ?? null);
                }
            }
            return;
        }

        this._closeLocalConsumer(consumerId, consumer);

        this.logger.client.debug('Consumer closed');
        this.emit('consumerClosed', { consumerId, consumer });
    }

    _getConsumerManagers() {
        return [this.audioConsumer, this.videoConsumer].filter(Boolean);
    }

    _markPendingConsumerState(consumerId, stateName, peerId = null) {
        let marked = false;
        const methodName = stateName === 'paused' ? 'markPendingPause' : 'markPendingResume';
        for (const manager of this._getConsumerManagers()) {
            if (typeof manager.isConsumerCreationPending !== 'function') {
                continue;
            }
            if (!manager.isConsumerCreationPending(consumerId)) {
                continue;
            }
            if (typeof manager[methodName] !== 'function') {
                throw new Error(`Consumer manager is missing ${methodName}`);
            }
            manager[methodName](consumerId, peerId);
            marked = true;
        }
        return marked;
    }

    async _handleConsumerPaused(data) {
        const { consumerId, peerId } = data;
        const consumer = this.stateManager.getConsumer(consumerId);

        if (!consumer) {
            if (this._markPendingConsumerState(consumerId, 'paused', peerId ?? null)) {
                this.logger.client.debug('Consumer pause arrived before local creation completed', {
                    consumerId
                });
                return;
            }

            this.logger.client.debug('Consumer not found for pause event', {
                hasConsumerId: Boolean(consumerId)
            });
            return;
        }

        consumer.pause();
        this.logger.client.debug('Consumer paused');
        this.emit('consumerPaused', { consumerId, consumer });
    }

    async _handleConsumerResumed(data) {
        const { consumerId, peerId } = data;
        const consumer = this.stateManager.getConsumer(consumerId);

        if (!consumer) {
            if (this._markPendingConsumerState(consumerId, 'resumed', peerId ?? null)) {
                this.logger.client.debug('Consumer resume arrived before local creation completed', {
                    consumerId
                });
                return;
            }

            this.logger.client.debug('Consumer not found for resume event', {
                hasConsumerId: Boolean(consumerId)
            });
            return;
        }

        consumer.resume();
        this.logger.client.debug('Consumer resumed');
        this.emit('consumerResumed', { consumerId, consumer });
    }

    async _handleConsumerLayersChanged(data) {
        const { consumerId, spatialLayer, temporalLayer } = data;
        this.logger.client.debug('Consumer layers changed:', {
            hasConsumerId: Boolean(consumerId),
            spatialLayer,
            temporalLayer
        });

        this.emit('consumerLayersChanged', { consumerId, spatialLayer, temporalLayer });
    }

    async _handleConsumerScore(data) {
        const { consumerId, score } = data;
        this.logger.client.debug('Consumer score update:', {
            hasConsumerId: Boolean(consumerId),
            hasScore: score !== undefined
        });
        this.emit('consumerScore', { consumerId, score });
    }

    async _handleProducerKeyframeRequested(data) {
        const producerId = (data?.producerId ?? '');
        if (!producerId) {
            throw new Error('[MessageHandler] producerKeyframeRequested requires producerId');
        }
        // a watcher's stall recovery requested a keyframe for our
        // native-sender screen share. RTCP PLI cannot reach the native
        // sender's DirectPush pipeline, so the server bridges the request over
        // signaling; CaptureProviderLifecycleOwner owns the producer and answers it.
        this.logger.client.debug('[producerKeyframeRequested] Forwarding to capture owner', {
            producerId
        });
        this.dispatchClientEvent(new CustomEvent('producer-keyframe-requested', {
            detail: { producerId }
        }));
    }

    async _handleProducerClosed(data) {
        const { producerId } = data;
        this.logger.client.debug('[producerClosed] Handler called', {
            hasProducerId: Boolean(producerId)
        });
        const normalizedProducerId = (producerId ?? '');
        if (normalizedProducerId && !this._closedProducerIds.has(normalizedProducerId)) {
            this._closedProducerIds.add(normalizedProducerId);
            this._roomPeerRosterClosedProducerCount += 1;
        }
        for (const [peerId, pendingProducers] of this._pendingProducersByPeerId.entries()) {
            const survivingProducers = pendingProducers.filter((producer) => producer.id !== normalizedProducerId);
            if (survivingProducers.length === 0) {
                this._pendingProducersByPeerId.delete(peerId);
            } else if (survivingProducers.length !== pendingProducers.length) {
                this._pendingProducersByPeerId.set(peerId, survivingProducers);
            }
        }
        await this.retireProducerFromServer(normalizedProducerId);
        this._cleanupClosedProducer(normalizedProducerId, 'producerClosed');
    }

    async _handleScreenShareWatcherRoster(data) {
        this.logger.client.debug('Received screenShareWatcherRoster update:', {
            ...this._summarizeWatcherUpdateForLog(data)
        });
        this.emit('screenShareWatcherRoster', data || {});
    }

    async _handleScreenShareWatcherDelta(data) {
        this.logger.client.debug('Received screenShareWatcherDelta update:', {
            ...this._summarizeWatcherUpdateForLog({
                ...data,
                watcherUserId: data?.watcher?.userId
            })
        });
        this.emit('screenShareWatcherDelta', data || {});
    }

    async _handleScreenShareWatcherLifecycle(data) {
        const eventType = data?.eventType;
        const isSupportedType = eventType === 'watcher-joined' || eventType === 'watcher-left';

        if (!data || !data.producerId || !data.watcherUserId || !isSupportedType) {
            this.logger.client.warn('[MessageHandler] Invalid screenShareWatcherLifecycle payload');
            return;
        }

        this.logger.client.debug('Received screenShareWatcherLifecycle update:', {
            ...this._summarizeWatcherUpdateForLog(data)
        });

        this.emit('screenShareWatcherLifecycle', data);
    }

    async _handleTransportClosed(data) {
        const { transportId, reason } = data;
        this.logger.client.debug('Transport closed by server', { transportId, reason: reason || null });
        this.emit('transportClosed', { transportId, reason });
    }

    async _handleServerMediaStats(data) {
        // Server-side detailed media stats for diagnostics dashboard
        this.logger.client.debug('Received server media stats:', {
            producerCount: data.producers?.length || 0,
            consumerCount: data.consumers?.length || 0,
            roomCount: data.roomSummaries?.length || 0
        });

        this.updateDiagnosticsPanel(data);

        this.emit('serverMediaStats', data);
    }

    async _handleServerDiagnostics(data) {
        this.logger.client.debug('Received server diagnostics snapshot:', {
            websocketClients: data?.snapshot?.connections?.websocketClients || 0,
            activeRooms: data?.snapshot?.rooms?.active || 0
        });

        this.emit('serverDiagnostics', data);
    }

    // Utility methods
    getHandler(event) {
        return this._handlers.get(event);
    }

    // Debug helpers
    getDebugInfo() {
        return {
            handlerCount: this._handlers.size,
            registeredEvents: Array.from(this._handlers.keys()),
            pendingProducerPeerCount: this._pendingProducersByPeerId.size,
            pendingProducerCount: Array.from(this._pendingProducersByPeerId.values())
                .reduce((total, producers) => total + producers.length, 0),
            roomPeerRosterPhase: this._roomPeerRosterPhase,
            appliedRosterRevision: this._appliedRosterRevision,
            deferredRosterRevision: this._deferredRoomPeerRoster?.roster?.rosterRevision ?? null,
            roomPeerRosterAppliedCount: this._roomPeerRosterAppliedCount,
            roomPeerRosterDeferredCount: this._roomPeerRosterDeferredCount,
            roomPeerRosterIgnoredStaleCount: this._roomPeerRosterIgnoredStaleCount,
            roomPeerRosterIgnoredEqualCount: this._roomPeerRosterIgnoredEqualCount,
            roomPeerRosterAddedPeerCount: this._roomPeerRosterAddedPeerCount,
            roomPeerRosterRemovedPeerCount: this._roomPeerRosterRemovedPeerCount,
            roomPeerRosterClosedPeerCount: this._closedPeerIds.size,
            roomPeerRosterQueuedProducerCount: this._roomPeerRosterQueuedProducerCount,
            roomPeerRosterClosedProducerCount: this._roomPeerRosterClosedProducerCount
        };
    }

    // Cleanup
    cleanup() {
        this.logger.client.debug('MessageHandler.cleanup()');

        // Clear all handlers
        this._handlers.clear();
        this._pendingProducersByPeerId.clear();
        this._closedPeerIds.clear();
        this._closedProducerIds.clear();
        this._roomPeerRosterPhase = 'idle';
        this._appliedRosterRevision = null;
        this._appliedRosterCanonicalBody = null;
        this._deferredRoomPeerRoster = null;
        this._roomPeerRosterAppliedCount = 0;
        this._roomPeerRosterDeferredCount = 0;
        this._roomPeerRosterIgnoredStaleCount = 0;
        this._roomPeerRosterIgnoredEqualCount = 0;
        this._roomPeerRosterAddedPeerCount = 0;
        this._roomPeerRosterRemovedPeerCount = 0;
        this._roomPeerRosterQueuedProducerCount = 0;
        this._roomPeerRosterClosedProducerCount = 0;

        // Emit cleanup event before removing listeners
        this.emit('cleanup');

        // Remove all event listeners from this EventEmitter
        this.removeAllListeners();

        this.logger.client.debug('[MessageHandler] Cleanup complete');
    }
}

export class StateManager {
    constructor(dependencies) {
        this.logger = dependencies.logger;
        
        // Core state
        this._roomId = null;
        this._mediaRoomId = null;
        this._roomName = null;
        this._roomType = 'voice';
        this._peerId = null;
        this._displayName = null;
        this._closed = false;
        
        // Collections
        this._peers = new Map();
        this._consumers = new Map();
        this._producers = new Map();
    }

    // Public state getters
    get roomId() { return this._roomId; }
    get mediaRoomId() { return this._mediaRoomId; }
    get roomName() { return this._roomName; }
    get roomType() { return this._roomType; }
    get peerId() { return this._peerId; }
    get displayName() { return this._displayName; }
    get closed() { return this._closed; }
    get peers() { return this._peers; }
    get consumers() { return this._consumers; }
    get producers() { return this._producers; }

    // Room state management
    setRoomInfo(roomId, roomName, roomType = 'voice', mediaRoomId) {
        if (typeof mediaRoomId !== 'string' || !mediaRoomId) {
            throw new Error('StateManager.setRoomInfo requires mediaRoomId');
        }
        const previousRoomId = this._roomId;
        
        this._roomId = roomId;
        this._mediaRoomId = mediaRoomId;
        this._roomName = roomName;
        this._roomType = roomType;
        
        this.logger.client.debug('Room info updated:', { 
            roomId, 
            mediaRoomId: this._mediaRoomId,
            roomName, 
            roomType,
            previousRoomId 
        });
    }

    setPeerInfo(peerId, displayName) {
        this._peerId = peerId;
        this._displayName = displayName;
        
        this.logger.client.debug('Peer info updated:', { peerId, displayName });
    }

    _getChangedKeys(target, data) {
        const changedKeys = [];
        if (!data || typeof data !== 'object') {
            return changedKeys;
        }

        for (const [key, value] of Object.entries(data)) {
            if (target[key] !== value) {
                changedKeys.push(key);
            }
        }

        return changedKeys;
    }

    // Peer management
    addPeer(peer) {
        const peerId = peer.id;
        if (this._peers.get(peerId) === peer) {
            return;
        }

        this._peers.set(peerId, peer);
        
        this.logger.client.debug('Peer added:', { peerId });
    }

    updatePeer(peerId, data) {
        const peer = this._peers.get(peerId);
        if (!peer) {
            this.logger.client.warn(`Attempted to update non-existent peer: ${peerId}`);
            return;
        }

        const changedKeys = this._getChangedKeys(peer, data);
        if (changedKeys.length === 0) {
            return;
        }

        Object.assign(peer, data);
        this._peers.set(peerId, peer);
        
        this.logger.client.debug('Peer updated:', { peerId, changedKeys });
    }

    removePeer(peerId) {
        const peer = this._peers.get(peerId);
        if (!peer) {
            this.logger.client.warn(`Attempted to remove non-existent peer: ${peerId}`);
            return;
        }

        this._peers.delete(peerId);
        
        this.logger.client.debug('Peer removed:', { peerId });
    }

    getPeer(peerId) {
        return this._peers.get(peerId);
    }

    getAllPeers() {
        return Array.from(this._peers.values());
    }

    // Consumer management
    addConsumer(consumer) {
        if (this._consumers.get(consumer.id) === consumer) {
            return;
        }

        this._consumers.set(consumer.id, consumer);
        
        this.logger.client.debug('Consumer added:', {
            id: consumer.id,
            kind: consumer.kind,
            producerId: consumer.producerId,
            peerId: consumer.appData?.peerId
        });
    }

    removeConsumer(consumerId) {
        const consumer = this._consumers.get(consumerId);
        if (!consumer) {
            this.logger.client.warn(`Attempted to remove non-existent consumer: ${consumerId}`);
            return;
        }

        this._consumers.delete(consumerId);
        
        this.logger.client.debug('Consumer removed:', {
            id: consumerId,
            kind: consumer.kind,
            producerId: consumer.producerId
        });
    }

    getConsumer(consumerId) {
        return this._consumers.get(consumerId);
    }

    getConsumersByPeerId(peerId) {
        return Array.from(this._consumers.values())
            .filter(consumer => consumer.appData?.peerId === peerId);
    }

    // Producer management
    addProducer(producer) {
        if (this._producers.get(producer.id) === producer) {
            return;
        }

        this._producers.set(producer.id, producer);
        
        this.logger.client.debug('Producer added:', {
            id: producer.id,
            kind: producer.kind,
            peerId: producer.appData?.peerId,
            share: producer.appData?.share === true
        });
    }

    removeProducer(producerId) {
        const producer = this._producers.get(producerId);
        if (!producer) {
            this.logger.client.warn(`Attempted to remove non-existent producer: ${producerId}`);
            return;
        }

        this._producers.delete(producerId);
        
        this.logger.client.debug('Producer removed:', {
            id: producerId,
            kind: producer.kind
        });
    }

    getProducer(producerId) {
        return this._producers.get(producerId);
    }

    // State queries
    getCurrentState() {
        return {
            roomId: this._roomId,
            mediaRoomId: this._mediaRoomId,
            roomName: this._roomName,
            roomType: this._roomType,
            peerId: this._peerId,
            displayName: this._displayName,
            closed: this._closed,
            peerCount: this._peers.size,
            consumerCount: this._consumers.size,
            producerCount: this._producers.size
        };
    }

    isClosed() {
        return this._closed;
    }

    // State reset and cleanup
    reset() {
        this.logger.client.debug('StateManager.reset()');

        this._roomId = null;
        this._mediaRoomId = null;
        this._roomName = null;
        this._roomType = 'voice';
        this._peerId = null;
        this._displayName = null;
        this._closed = false;

        this._peers.clear();
        this._consumers.clear();
        this._producers.clear();
    }

    close() {
        this.logger.client.debug('StateManager.close()');
        
        this._closed = true;
    }

    // Debug helpers
    getDebugInfo() {
        return {
            state: this.getCurrentState(),
            peers: Array.from(this._peers.entries()),
            consumers: Array.from(this._consumers.entries()).map(([id, consumer]) => ({
                id,
                kind: consumer.kind,
                producerId: consumer.producerId,
                peerId: consumer.appData?.peerId,
                paused: consumer.paused
            })),
            producers: Array.from(this._producers.entries()).map(([id, producer]) => ({
                id,
                kind: producer.kind,
                paused: producer.paused,
                appData: producer.appData
            }))
        };
    }
}

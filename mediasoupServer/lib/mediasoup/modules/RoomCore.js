// RoomCore.js - Core room functionality and lifecycle management
import { EventEmitter } from 'events';
import Logger from '../../Logger.js';

const logger = new Logger('RoomCore');

export class RoomCore extends EventEmitter {
    constructor({
        roomId,
        webRtcServer,
        mediasoupWorkerPid,
        mediasoupRouter,
        audioLevelObserver,
        activeSpeakerObserver,
        consumerReplicas,
        roomName,
        isCallRoom,
        maxParticipants
    }) {
        super();
        this.setMaxListeners(Infinity);
        
        this._roomId = roomId;
        this._closed = false;
        this._webRtcServer = webRtcServer;
        this._mediasoupWorkerPid = mediasoupWorkerPid;
        this._mediasoupRouter = mediasoupRouter;
        this._audioLevelObserver = audioLevelObserver;
        this._activeSpeakerObserver = activeSpeakerObserver;
        this._roomName = roomName;
        this._isCallRoom = isCallRoom;
        this._maxParticipants = maxParticipants;
        this._consumerReplicas = consumerReplicas || 0;
        this._networkThrottled = false;
        
        // Maps for tracking room entities
        this._broadcasters = new Map();
        this._peers = new Map();
        this._producers = new Map();
        this._consumers = new Map();
        this._producerTransportIds = new Map();
        this._consumerTransportIds = new Map();
        this._producerFinalizers = new Map();
        this._worker = null;
        this._workerExit = null;

        // Bot placeholder - can be set externally
        this._bot = null;
    }
    
    get roomId() {
        return this._roomId;
    }
    
    get roomName() {
        return this._roomName;
    }
    
    get closed() {
        return this._closed;
    }
    
    get mediasoupRouter() {
        return this._mediasoupRouter;
    }
    
    get webRtcServer() {
        return this._webRtcServer;
    }

    get mediasoupWorkerPid() {
        return this._mediasoupWorkerPid;
    }
    
    get audioLevelObserver() {
        return this._audioLevelObserver;
    }
    
    get activeSpeakerObserver() {
        return this._activeSpeakerObserver;
    }
    
    get consumerReplicas() {
        return this._consumerReplicas;
    }

    get maxParticipants() {
        return this._maxParticipants;
    }

    get isCallRoom() {
        return this._isCallRoom;
    }
    
    get peers() {
        return this._peers;
    }
    
    get broadcasters() {
        return this._broadcasters;
    }
    
    get producers() {
        return this._producers;
    }
    
    get consumers() {
        return this._consumers;
    }

    get producerTransportIds() {
        return this._producerTransportIds;
    }

    get consumerTransportIds() {
        return this._consumerTransportIds;
    }

    get producerFinalizers() {
        return this._producerFinalizers;
    }

    registerProducerFinalizer(producerId, finalizer) {
        if (typeof producerId !== 'string' || producerId.trim() !== producerId || producerId.length === 0) {
            throw new TypeError('Producer finalizer requires a canonical producerId');
        }
        if (typeof finalizer !== 'function') {
            throw new TypeError('Producer finalizer must be a function');
        }
        if (this._producerFinalizers.has(producerId)) {
            throw new Error(`Producer finalizer already exists for ${producerId}`);
        }
        this._producerFinalizers.set(producerId, finalizer);
        return finalizer;
    }

    getProducerFinalizer(producerId) {
        return this._producerFinalizers.get(producerId) || null;
    }

    finalizeProducer(producerId, reason) {
        const finalizer = this.getProducerFinalizer(producerId);
        return finalizer ? finalizer(reason) : false;
    }

    retainWorker(worker) {
        this._worker = worker;
        this._workerExit = new Promise((resolve) => { worker.once('subprocessclose', resolve); });
    }

    get bot() {
        return this._bot;
    }
    
    set bot(bot) {
        this._bot = bot;
    }
    
    getRouterRtpCapabilities() {
        return this._mediasoupRouter.rtpCapabilities;
    }
    
    close() {
        logger.debug('close()');

        const failures = [];
        this._closed = true;

        for (const producer of Array.from(this._producers.values())) {
            const finalizer = this.getProducerFinalizer(producer.id);
            try {
                if (!producer.closed) producer.close();
            } catch (error) {
                failures.push(error);
            }
            try {
                if (finalizer) finalizer('room-core-close');
            } catch (error) {
                if (!failures.includes(error)) failures.push(error);
            }
        }
        for (const finalizer of Array.from(this._producerFinalizers.values())) {
            try {
                finalizer('room-core-orphan');
            } catch (error) {
                if (!failures.includes(error)) failures.push(error);
            }
        }
        try {
            this._mediasoupRouter.close();
        } catch (error) {
            failures.push(error);
        }
        if (this._bot) {
            try {
                this._bot.close();
            } catch (error) {
                failures.push(error);
            }
        }
        if (
            this._producers.size !== 0
            || this._producerTransportIds.size !== 0
            || this._producerFinalizers.size !== 0
        ) {
            failures.push(new Error('RoomCore producer terminal state is not empty'));
        }
        try {
            this.emit('close');
        } catch (error) {
            failures.push(error);
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, `Failed to close RoomCore ${this._roomId}`);
        }
    }
}

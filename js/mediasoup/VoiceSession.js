import { mediaResult, normalizeVoiceResponse, normalizeRemoteResponse, runMediaCommand } from './voiceOwnerResults.js';
import { EventEmitter } from './core/EventEmitter.js';
import { createScreenShareWatcherRosterOwner } from './screenShareWatcherRosterOwner.js';
import { createRtpTelemetrySnapshotOwner } from './rtpTelemetrySnapshotOwner.js';
import { assertExactRoomPeerRosterDTO } from '../../shared/roomDtoContract.mjs';
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

const JOINED_ROOM_ENVELOPE_FIELDS = Object.freeze(['event', 'message', 'data', 'id']);
const JOINED_ROOM_DATA_FIELDS = Object.freeze(['roomId', 'roomName', 'roomType', 'peers', 'rosterRevision']);

function assertExactFields(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const expected = new Set(fields);
    const unexpected = Object.keys(value).filter((field) => !expected.has(field));
    const missing = fields.filter((field) => !Object.prototype.hasOwnProperty.call(value, field));
    if (unexpected.length > 0 || missing.length > 0) {
        throw new Error(`${label} has an invalid exact-field shape`);
    }
    return value;
}

function cloneDirectoryPeer(peer) {
    const producers = Object.freeze((Array.isArray(peer?.producers) ? peer.producers : []).map((producer) => {
        const appData = producer?.appData && typeof producer.appData === 'object'
            ? Object.freeze({ ...producer.appData })
            : producer?.appData;
        return Object.freeze({
            id: producer?.id,
            kind: producer?.kind,
            appData
        });
    }));
    return Object.freeze({
        id: peer?.id,
        userId: peer?.userId,
        displayName: peer?.displayName,
        avatarUrl: peer?.avatarUrl ?? null,
        avatarVersion: peer?.avatarVersion ?? null,
        avatarHash: peer?.avatarHash ?? null,
        producers
    });
}

function cloneRenderPeer(peer) {
    const producers = Object.freeze((Array.isArray(peer?.producers) ? peer.producers : []).map((producer) => {
        const appData = producer?.appData && typeof producer.appData === 'object'
            ? Object.freeze({ ...producer.appData })
            : producer?.appData;
        return Object.freeze({ ...producer, appData });
    }));
    return Object.freeze({ ...peer, producers });
}

export class VoiceSession extends EventEmitter {
    constructor(options) {
        super();
        if (!options || typeof options !== 'object') {
            throw new Error('VoiceSession requires an options object');
        }
        const requiredFunctions = [
            'socketRequest',
            'getPendingRequestSnapshot',
            'joinVoiceRoom',
            'getUserVolumeManager',
            'dispatchClientEvent',
            'getMediaEncryptionManager',
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'applyScreenSharePolicy',
            'getSharedMicManager',
            'getMicProcessingConfigApi',
            'getDesiredMicMuted',
            'getLoopbackMuteRequested',
            'createRemoteStreamElement',
            'getSelectedAudioOutput',
            'getScreenWatchManager',
            'getTabManager',
            'getChatUI',
            'getDiagnosticsPanel',
            'getCaptureTelemetryCollector',
            'getCaptureProviderLifecycleOwner',
            'getAuthenticatedAssetPath',
            'isSocketOpen',
            'createRequestManager',
            'createStateManager',
            'createDeviceManager',
            'createTransportManager',
            'createAudioProducer',
            'createVideoProducer',
            'createScreenProducer',
            'createAudioConsumer',
            'createVideoConsumer',
            'createMessageHandler',
            'createPeerUIManager'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof options[fnName] !== 'function') {
                throw new Error(`VoiceSession requires options.${fnName} function`);
            }
        }
        if (!options.logger || typeof options.logger !== 'object') {
            throw new Error('VoiceSession requires options.logger object');
        }
        if (!options.multiRoomManager || typeof options.multiRoomManager !== 'object') {
            throw new Error('VoiceSession requires options.multiRoomManager object');
        }
        const renderedRoomOwnerRequiredMethods = ['updateRoom', 'renderRoomsList', 'getDebugInfo'];
        for (const methodName of renderedRoomOwnerRequiredMethods) {
            if (typeof options.sharedRenderedRoomOwner?.[methodName] !== 'function') {
                throw new Error(`VoiceSession requires options.sharedRenderedRoomOwner.${methodName} function`);
            }
        }
        if (typeof options.sharedRoomDirectoryManager?.refreshRooms !== 'function') {
            throw new Error('VoiceSession requires options.sharedRoomDirectoryManager.refreshRooms function');
        }
        if (!Number.isSafeInteger(options.connectionGeneration) || options.connectionGeneration < 1) {
            throw new Error('VoiceSession requires options.connectionGeneration positive safe integer');
        }

        this.logger = options.logger;
        this.options = options;
        this.getCaptureTelemetryCollector = options.getCaptureTelemetryCollector;
        this.getAuthenticatedAssetPath = options.getAuthenticatedAssetPath;
        this.dispatchClientEvent = options.dispatchClientEvent;
        if (typeof options.sessionScope?.child !== 'function') throw new TypeError('VoiceSession requires sessionScope');
        for (const name of ['bindSessionStop', 'closeSession', 'registerRemoteResource', 'reportOwnerFailure', 'getRetirementView']) {
            if (typeof options[name] !== 'function') throw new TypeError(`VoiceSession requires ${name}`);
        }
        this._sessionScope = options.sessionScope;
        this._managerOwners = new Map();
        options.bindSessionStop(() => this._stopLocalMedia());
        this._startupOwner = this._sessionScope.child('startup');
        this._startupPromise = null;
        this._initialMediaStartupPromise = null;
        this._ownsPeerUIManager = true;
        this.requestOwner = String(options.requestOwner || '').trim();
        if (!this.requestOwner) {
            throw new Error('VoiceSession requires options.requestOwner');
        }
        this.hiddenRoom = options.hiddenRoom === true;
        this.sessionLifecycleState = 'idle';
        this.isRetiring = false;
        this.mediaFault = null;
        
        // Initialize all managers with dependency injection
        this._initializeManagers(options);
        this._watchedWebcamSenderDeviceIds = new Set();
        this._pendingReplacementWebcamProducerIds = new Set();
        this._unregisterRoomKeyEndpoint = null;
        this._unregisterRoomOperation = null;
        
        // Set up inter-module communication
        if (this._ownsPeerUIManager) this._sessionScope.adopt('peer-ui', this.peerUIManager, manager => manager.cleanup());
        this._sessionScope.adopt('voice-events', this, session => session.removeAllListeners());
        this._setupModuleCommunication();

        this.logger.client.debug('VoiceSession initialized with modular architecture');
    }

    reconcileDirectoryRoomSnapshot(room) {
        const roomId = (room?.roomId ?? '');
        const sessionRoomId = (this.roomId ?? '');
        if (!roomId || roomId !== sessionRoomId) {
            return null;
        }
        if (!Array.isArray(room.peers)) {
            throw new Error('VoiceSession directory reconciliation requires room.peers');
        }
        if (
            !this.stateManager
            || typeof this.stateManager.getPeer !== 'function'
            || typeof this.stateManager.updatePeer !== 'function'
            || !(this.stateManager.peers instanceof Map)
        ) {
            throw new Error('VoiceSession directory reconciliation requires active peer state');
        }
        for (const snapshotPeer of room.peers) {
            const peerId = (snapshotPeer?.id ?? '');
            if (!peerId) {
                continue;
            }
            const existingPeer = this.stateManager.getPeer(peerId);
            if (!existingPeer) {
                continue;
            }
            const nextPeerData = {};
            for (const field of ['displayName', 'userId', 'avatar', 'avatarUrl', 'avatarVersion', 'avatarHash']) {
                if (existingPeer[field] !== snapshotPeer[field]) {
                    nextPeerData[field] = snapshotPeer[field];
                }
            }
            if (Object.keys(nextPeerData).length > 0) {
                this.stateManager.updatePeer(peerId, nextPeerData);
            }
        }
        return Object.freeze(Array.from(this.stateManager.peers.values(), cloneDirectoryPeer));
    }

    getPeerRenderSnapshot(peers = this.stateManager?.peers) {
        if (!(peers instanceof Map)) {
            throw new Error('VoiceSession peer rendering requires active peer state');
        }
        return Object.freeze(Array.from(peers.values(), cloneRenderPeer));
    }

    _createOwnedManager(name, parent, factory, dependencies) {
        let manager = null;
        const owner = parent.child(name, { stop: () => { manager?.stopMedia(); } });
        this._managerOwners.set(name, owner);
        manager = factory({ ...dependencies, ownerScope: owner.scope,
            retireManager: reason => owner.retire(reason).then(outcome => {
                for (const failure of [...outcome.disposerFailures, ...outcome.bodyFailures]) this.options.reportOwnerFailure(failure);
                return outcome;
            }),
            registerRemoteResource: this.options.registerRemoteResource,
            reportOwnerFailure: failure => { this.options.reportOwnerFailure(failure); this._markMediaFault(failure.stage, failure.error); } });
        owner.scope.adopt('manager-events', manager, resource => resource.removeAllListeners());
        return manager;
    }

    _initializeManagers(options) {
        // Shared request path for all mediasoup managers.
        this.requestManager = options.createRequestManager({
            logger: this.logger,
            socketRequest: options.socketRequest,
            getPendingRequestSnapshot: options.getPendingRequestSnapshot
        });
        if (!this.requestManager || typeof this.requestManager.sendRequest !== 'function') {
            throw new Error('VoiceSession options.createRequestManager must return a request manager with sendRequest');
        }
        const request = this.requestManager.sendRequest.bind(this.requestManager);

        // Core managers
        this.stateManager = options.createStateManager({ logger: this.logger });
        if (!this.stateManager || typeof this.stateManager.setRoomInfo !== 'function') {
            throw new Error('VoiceSession options.createStateManager must return a state manager with setRoomInfo');
        }
        this._sessionScope.adopt('room-state', this.stateManager, manager => manager.close());
        this.deviceManager = options.createDeviceManager({
            logger: this.logger,
            handlerName: options.handlerName 
        });
        if (!this.deviceManager || typeof this.deviceManager.initialize !== 'function') {
            throw new Error('VoiceSession options.createDeviceManager must return a device manager with initialize');
        }
        this.transportManager = this._createOwnedManager('transportManager', this._sessionScope, options.createTransportManager, {
            request,
            applyScreenSharePolicy: options.applyScreenSharePolicy,
            logger: this.logger,
            deviceManager: this.deviceManager,
            stateManager: this.stateManager,
            mediaTransformController: options.getMediaTransformController(),
            options: options
        });
        if (!this.transportManager || typeof this.transportManager.createSendTransport !== 'function') {
            throw new Error('VoiceSession options.createTransportManager must return a transport manager with createSendTransport');
        }

        // Multi-room manager is owned by the media runtime manager module.
        // RealtimeSession._applyActiveVoiceSession is the only publisher of
        // the active voice session; this session must never publish itself.
        this.multiRoomManager = options.multiRoomManager;
        this.getScreenWatchManager = options.getScreenWatchManager;
        this.mediaEncryptionManager = options.getMediaEncryptionManager();
        this.mediaTransformController = options.getMediaTransformController();
        if (
            !this.mediaEncryptionManager ||
            typeof this.mediaEncryptionManager.enterRoom !== 'function' ||
            typeof this.mediaEncryptionManager.registerRoomEndpoint !== 'function'
        ) {
            throw new Error('VoiceSession requires a MediaEncryptionManager');
        }
        if (
            !this.mediaTransformController ||
            typeof this.mediaTransformController.attachSenderTransform !== 'function' ||
            typeof this.mediaTransformController.attachReceiverTransform !== 'function'
        ) {
            throw new Error('VoiceSession requires a MediaTransformController');
        }

        // Producer managers
        this.audioProducer = this._createOwnedManager('audioProducer', this.transportManager.sendScope, options.createAudioProducer, {
            request,
            logger: this.logger,
            transportManager: this.transportManager,
            stateManager: this.stateManager,
            audioInputDeviceId: options.audioInputDeviceId,
            dispatchClientEvent: options.dispatchClientEvent,
            getSharedMicManager: options.getSharedMicManager,
            getMicProcessingConfigApi: options.getMicProcessingConfigApi,
            getDesiredMicMuted: options.getDesiredMicMuted,
            getLoopbackMuteRequested: options.getLoopbackMuteRequested,
            mediaEncryptionManager: this.mediaEncryptionManager,
            mediaTransformController: this.mediaTransformController,
            options: options
        });
        if (
            !this.audioProducer ||
            typeof this.audioProducer.enable !== 'function' ||
            typeof this.audioProducer.retireProducerFromServer !== 'function'
        ) {
            throw new Error('VoiceSession options.createAudioProducer must return an audio producer with server retirement');
        }

        this.videoProducer = this._createOwnedManager('videoProducer', this.transportManager.sendScope, options.createVideoProducer, {
            request,
            logger: this.logger,
            transportManager: this.transportManager,
            stateManager: this.stateManager,
            mediaEncryptionManager: this.mediaEncryptionManager,
            mediaTransformController: this.mediaTransformController,
            options: options
        });
        if (
            !this.videoProducer ||
            typeof this.videoProducer.enable !== 'function' ||
            typeof this.videoProducer.retireProducerFromServer !== 'function'
        ) {
            throw new Error('VoiceSession options.createVideoProducer must return a video producer with server retirement');
        }

        this.screenProducer = this._createOwnedManager('screenProducer', this._sessionScope, options.createScreenProducer, {
            request,
            logger: this.logger,
            transportManager: this.transportManager,
            stateManager: this.stateManager,
            electronBridge: options.electronBridge || null,
            screenShareEncodingConfigApi: options.getScreenShareEncodingConfigApi?.(),
            mediaEncryptionManager: this.mediaEncryptionManager,
            mediaTransformController: this.mediaTransformController,
            options: options
        });
        if (
            !this.screenProducer ||
            typeof this.screenProducer.enable !== 'function' ||
            typeof this.screenProducer.retireProducerFromServer !== 'function'
        ) {
            throw new Error('VoiceSession options.createScreenProducer must return a screen producer with server retirement');
        }

        // Consumer managers
        this.audioConsumer = this._createOwnedManager('audioConsumer', this.transportManager.recvScope, options.createAudioConsumer, {
            request,
            logger: this.logger,
            transportManager: this.transportManager,
            stateManager: this.stateManager,
            getUserVolume: (userId) => {
                const userVolumeManager = options.getUserVolumeManager();
                if (!userVolumeManager || typeof userVolumeManager.getUserVolume !== 'function') {
                    return { volumeLevel: 1.0, isMuted: false };
                }
                const serverProfileId = (options.getActiveServerProfileId?.() || '');
                if (!serverProfileId) {
                    return { volumeLevel: 1.0, isMuted: false };
                }
                return userVolumeManager.getUserVolume({ serverProfileId, userId }) || { volumeLevel: 1.0, isMuted: false };
            },
            getSelectedAudioOutput: options.getSelectedAudioOutput,
            dispatchClientEvent: options.dispatchClientEvent,
            mediaEncryptionManager: this.mediaEncryptionManager,
            mediaTransformController: this.mediaTransformController,
            options: options
        });
        if (!this.audioConsumer || typeof this.audioConsumer.handleNewAudioConsumer !== 'function') {
            throw new Error('VoiceSession options.createAudioConsumer must return an audio consumer with handleNewAudioConsumer');
        }

        this.videoConsumer = this._createOwnedManager('videoConsumer', this.transportManager.recvScope, options.createVideoConsumer, {
            request,
            logger: this.logger,
            transportManager: this.transportManager,
            stateManager: this.stateManager,
            createRemoteStreamElement: options.createRemoteStreamElement,
            mediaEncryptionManager: this.mediaEncryptionManager,
            mediaTransformController: this.mediaTransformController,
            options: options
        });
        if (!this.videoConsumer || typeof this.videoConsumer.handleNewVideoConsumer !== 'function') {
            throw new Error('VoiceSession options.createVideoConsumer must return a video consumer with handleNewVideoConsumer');
        }


        this.messageHandler = options.createMessageHandler({
            logger: this.logger,
            socket: options.socket,
            stateManager: this.stateManager,
            transportManager: this.transportManager,
            audioConsumer: this.audioConsumer,
            videoConsumer: this.videoConsumer,
            multiRoomManager: this.multiRoomManager,
            getScreenWatchManager: options.getScreenWatchManager,
            dispatchClientEvent: options.dispatchClientEvent,
            retireProducerFromServer: async (producerId) => await this.retireProducerFromServer(producerId),
            updateRoom: this.updateRoom.bind(this),
            getRoomData: this._getRoomData.bind(this),
            updateDiagnosticsPanel: (data) => {
                const diagnosticsPanel = options.getDiagnosticsPanel();
                if (diagnosticsPanel && typeof diagnosticsPanel.updateServerStats === 'function') {
                    diagnosticsPanel.updateServerStats(data);
                }
            }
        });
        if (
            !this.messageHandler ||
            typeof this.messageHandler.handleEvent !== 'function' ||
            typeof this.messageHandler.beginRoomPeerRosterJoin !== 'function' ||
            typeof this.messageHandler.applyRoomPeerRoster !== 'function' ||
            typeof this.messageHandler.resetRoomPeerRosterJoin !== 'function'
        ) {
            throw new Error('VoiceSession options.createMessageHandler must return a message handler with room peer roster reconciliation');
        }

        this._sessionScope.adopt('message-handler', this.messageHandler, manager => manager.cleanup());
        this.watcherRoster = createScreenShareWatcherRosterOwner({
            logger: this.logger,
            messageHandler: this.messageHandler,
            requestScreenShareKeyframe: ({ producerId }) => {
                this.dispatchClientEvent(new CustomEvent('producer-keyframe-requested', {
                    detail: { producerId }
                }));
            },
            getRoomId: () => this.stateManager.roomId,
            rosterEnabled: options.screenShareWatcherRosterEnabled,
            notificationsEnabled: options.screenShareWatcherNotificationsEnabled
        });
        this._sessionScope.adopt('watcher-roster', this.watcherRoster, owner => owner.cleanup());
        this.rtpTelemetry = createRtpTelemetrySnapshotOwner({
            logger: this.logger,
            getScreenProducer: () => this.screenProducer,
            getTransportManager: () => this.transportManager,
            getCaptureTelemetryCollector: options.getCaptureTelemetryCollector
        });

        // UI managers
        const sharedPeerUIManager = (
            options.sharedPeerUIManager
            && typeof options.sharedPeerUIManager.renderPeer === 'function'
            && typeof options.sharedPeerUIManager.handlePeerInteraction === 'function'
        ) ? options.sharedPeerUIManager : null;

        if (sharedPeerUIManager) {
            this.peerUIManager = sharedPeerUIManager;
            this._ownsPeerUIManager = false;
        } else {
            this.peerUIManager = options.createPeerUIManager({
                logger: this.logger,
                getStateManager: () => this.stateManager,
                getCurrentRoomId: () => this.stateManager?.roomId || null,
                getUserVolume: (userId) => {
                    const userVolumeManager = options.getUserVolumeManager();
                    if (!userVolumeManager || typeof userVolumeManager.getUserVolume !== 'function') {
                        return { volumeLevel: 1.0, isMuted: false };
                    }
                    const serverProfileId = (options.getActiveServerProfileId?.() || '');
                    if (!serverProfileId) {
                        return { volumeLevel: 1.0, isMuted: false };
                    }
                    return userVolumeManager.getUserVolume({ serverProfileId, userId }) || { volumeLevel: 1.0, isMuted: false };
                },
                setUserVolume: async (userId, volumeLevel, isMuted) => {
                    const userVolumeManager = options.getUserVolumeManager();
                    if (!userVolumeManager || typeof userVolumeManager.setUserVolume !== 'function') {
                        throw new Error('VoiceSession PeerUIManager dependency error: UserVolumeManager is unavailable');
                    }
                    const serverProfileId = (options.getActiveServerProfileId?.() || '');
                    if (!serverProfileId) {
                        throw new Error('VoiceSession PeerUIManager dependency error: active server profile is unavailable');
                    }
                    await userVolumeManager.setUserVolume({
                        serverProfileId,
                        userId,
                        volumeLevel,
                        isMuted
                    });
                },
                setPeerVolume: (peerId, volume) => {
                    return this.audioConsumer.setPeerVolume(peerId, volume);
                },
                togglePeerMute: (peerId, requestedMuted = null) => {
                    if (typeof requestedMuted === 'boolean' && typeof this.audioConsumer.setPeerMuted === 'function') {
                        return this.audioConsumer.setPeerMuted(peerId, requestedMuted);
                    }
                    return this.audioConsumer.togglePeerMute(peerId);
                },
                getAuthenticatedAssetPath: this.getAuthenticatedAssetPath,
                consumeAndDisplayWebcamStream: async (producerId, peerDisplayName) => {
                    return await this.watchWebcam(producerId);
                },
                watchScreenShare: async (params) => {
                    const screenWatchManager = this.getScreenWatchManager();
                    if (!screenWatchManager) {
                        throw new Error('VoiceSession PeerUIManager dependency error: ScreenWatchManager is unavailable');
                    }
                    return await screenWatchManager.watchScreenShare(params);
                }
            });
            if (!this.peerUIManager || typeof this.peerUIManager.renderPeer !== 'function') {
                throw new Error('VoiceSession options.createPeerUIManager must return a peer UI manager with renderPeer');
            }
        }

        this.renderedRoomOwner = options.sharedRenderedRoomOwner;
        this.roomDirectoryManager = options.sharedRoomDirectoryManager;

        const mediaRoomId = typeof options.mediaRoomId === 'string'
            ? options.mediaRoomId
            : '';
        if (!mediaRoomId) {
            throw new Error('VoiceSession requires mediaRoomId');
        }

        // Set basic room info
        this.stateManager.setRoomInfo(
            options.roomId,
            options.roomName,
            options.roomType,
            mediaRoomId
        );
        this.stateManager.setPeerInfo(options.peerId, options.displayName);
    }

    _resolveAvatarMetadata(userLike) {
        if (!userLike || typeof userLike !== 'object') {
            return {
                userId: null,
                avatarUrl: null,
                avatarVersion: null,
                avatarHash: null,
            };
        }

        const helper = this.getAuthenticatedAssetPath();
        const resolvedAvatar = helper.normalizeUserAvatarAssetPath(userLike.avatarUrl) || null;
        return {
            userId: userLike.id || null,
            avatarUrl: resolvedAvatar,
            avatarVersion: userLike.avatarVersion ?? null,
            avatarHash: userLike.avatarHash ?? null
        };
    }

    _setupModuleCommunication() {
        // Set up cross-module event communication
        this.transportManager.on('sendTransportConnectionChange', (state) => {
            this.logger.client.debug('Send transport connection state:', state);
            if (state === 'connected') {
                this._handleTransportConnected();
            } else if (state === 'failed') {
                return this._handleTransportFailed('send');
            } else if (state === 'disconnected') {
                this._handleTransportDisconnected('send');
            }
        });

        this.transportManager.on('recvTransportConnectionChange', (state) => {
            this.logger.client.debug('Receive transport connection state:', state);
            if (state === 'failed') {
                return this._handleTransportFailed('recv');
            } else if (state === 'disconnected') {
                this._handleTransportDisconnected('recv');
            }
        });

        this.messageHandler.on('transportClosed', ({ transportId, reason }) => {
            const transportType = this.transportManager.getTransportTypeById(transportId);
            if (!transportType) {
                this.logger.client.debug('Server closed non-session transport', {
                    transportId,
                    reason
                });
                return;
            }

            // same split as _handleTransportFailed — a server-closed transport
            // during teardown or after the socket died is an expected flow.
            if (this._isExpectedTransportFailure()) {
                this.logger.client.debug('[VoiceSession] Server closed transport during expected teardown', {
                    transportType,
                    transportId,
                    reason
                });
            } else {
                this.logger.client.warn(`Server closed ${transportType} transport ${transportId}: ${reason}`);
            }
            return this._handleTransportFailed(transportType);
        });

        this.messageHandler.on('newProducer', (data) => {
            this.emit('newProducer', data);
            void this._restoreReplacementWebcamWatch(data).catch((error) => {
                this.logger.client.error('[VoiceSession] Failed to restore replacement webcam watch:', error);
            });
        });

        this.messageHandler.on('producerClosed', (data) => {
            this.emit('producerClosed', data);
        });

        this.messageHandler.on('consumerRelationState', (data) => {
            this.emit('consumerRelationState', data);
        });

        this.messageHandler.on('voiceSpeakingState', (data) => {
            this.emit('voiceSpeakingState', data);
        });

        this.messageHandler.on('newPeer', (data) => {
            this.emit('newPeer', data);
        });

        this.messageHandler.on('peerClosed', (data) => {
            this.emit('peerClosed', data);
        });

        this.messageHandler.on('serverDiagnostics', (data) => {
            this.emit('serverDiagnostics', data);
        });

        this.messageHandler.on('serverMediaStats', (data) => {
            this.emit('serverMediaStats', data);
        });

    }

    _handleTransportConnected() {
        this.logger.client.debug('_handleTransportConnected() called', {
            roomType: this.stateManager.roomType
        });
        // Chat uses WebSockets (WebSocketChatClient), not DataChannels
    }

    // a transport failing because this session is tearing down, or because its
    // socket is already gone, is an expected flow rather than a media-path fault.
    _isExpectedTransportFailure() {
        if (this._sessionScope.retired) {
            return true;
        }
        return !this.options.isSocketOpen(this.options.socket);
    }

    _handleTransportFailed(transportType) {
        if (this._isExpectedTransportFailure()) return Promise.resolve(mediaResult('cancelled', 'session-retired'));
        return runMediaCommand(this._sessionScope, 'transport-failure', async scope => {
            const result = await scope.wait('ice-restart', () => this.restartIce());
            try {
                return scope.commit('ice-restart-events', () => {
                    if (result.disposition === 'refused') this.emit('connectionRefused', { type: 'iceRefused', transportType, refusal: result.value });
                    if (result.disposition === 'failed') {
                        this.options.reportOwnerFailure(Object.freeze({ owner: this.requestOwner, stage: 'ice-restart', error: result.failure }));
                        this.emit('connectionError', { type: 'iceFailed', transportType, error: result.failure });
                    }
                    return result;
                });
            } catch (error) {
                if (scope.isCancellation(error) && result.disposition === 'refused') return result;
                throw error;
            }
        }, this.options.reportOwnerFailure);
    }

    _handleTransportDisconnected(transportType) {
        if (this._isExpectedTransportFailure()) {
            this.logger.client.debug(`[VoiceSession] Transport ${transportType} disconnected during expected teardown`);
        } else {
            this.logger.client.warn(`Transport ${transportType} disconnected`);
        }
        this.emit('transportDisconnected', { transportType });
        // Note: 'disconnected' may recover on its own, so we don't immediately restart ICE
        // The transport may transition to 'connected' or 'failed' from here
    }



    async join(roomId) {
        const scope = this._startupOwner.scope;
        try {
            this._startupPromise = scope.run('voice-join', operation => this._join(roomId, operation));
            return await this._startupPromise;
        }
        catch (error) {
            if (scope.isCancellation(error)) return mediaResult('cancelled', 'session-retired');
            const failure = Object.freeze({ owner: this.requestOwner, stage: 'startup', error });
            this.options.reportOwnerFailure(failure);
            return mediaResult('failed', 'startup-failed', null, error);
        }
    }

    async _join(roomId, operation) {
        this._unregisterRoomOperation = operation.adopt('room-operation', this.mediaEncryptionManager.registerRoomOperation({
            roomId: this.stateManager.mediaRoomId, close: (cause) => this._handleRoomKeysEnded(cause)
        }), async unregister => {
            await this._startupPromise.then(() => {}, () => {});
            unregister();
        });
        this.logger.client.debug('VoiceSession.join():', roomId);
        this.sessionLifecycleState = 'joining';
        
            // Get router capabilities
            const routerRtpCapabilities = await operation.wait('capabilities', () => normalizeVoiceResponse(operation, this.requestManager.sendRequest('getRtpCapabilities', {
                roomId: roomId
            }), this.options.socket, 'getRtpCapabilities', this.options.requestOwner, { roomId }));

            this.logger.client.debug('Received router RTP capabilities');
            
            // Initialize device
            if (routerRtpCapabilities.disposition) return routerRtpCapabilities;
            await operation.run('voice-device-initialize', () => this.deviceManager.initialize(routerRtpCapabilities.data, operation));
            
            operation.commit('peer-admission', () => {});
            const peer = await operation.wait('create-peer', () => normalizeVoiceResponse(operation, this.requestManager.sendRequest('createPeer', {
                roomId: roomId,
                displayName: this.stateManager.displayName
            }), this.options.socket, 'createPeer', this.options.requestOwner));
            if (peer.disposition) return peer;

            const roomKeys = await operation.wait('room-keys', () => Promise.resolve().then(() => this.mediaEncryptionManager.enterRoom(this.stateManager.mediaRoomId)).catch(error => {
                if (this.mediaEncryptionManager.isRoomKeysEnded(error, this.stateManager.mediaRoomId)) return operation.commit('room-ended', () => mediaResult('target-gone', 'room-keys-ended'));
                if (isExpectedPreconditionError(error)) return operation.commit('room-keys-not-ready', () => {
                    this.logger.client.debug('[VoiceSession] Room keys not ready', { stage: 'room-keys', reason: 'expected-precondition' }, error);
                    return mediaResult('not-ready', 'expected-precondition');
                });
                throw error;
            }), () => {});
            if (roomKeys.disposition) return roomKeys;
            operation.commit('room-key-endpoint-index', () => { this._unregisterRoomKeyEndpoint = operation.adopt('room-key-endpoint', this.mediaEncryptionManager.registerRoomEndpoint({
                roomId: roomKeys.roomId,
                roomIncarnationId: roomKeys.roomIncarnationId,
                mlsGroupId: roomKeys.mlsGroupId,
                close: (cause) => this._handleRoomKeysEnded(cause)
            }), unregister => unregister()); });

            for (const [enabled, create] of [[this.options.produce, () => this.transportManager.createSendTransport(roomId, this.options.produce)],
                [this.options.consume, () => this.transportManager.createRecvTransport(roomId, this.options.consume)]]) {
                if (!enabled) continue;
                const result = await operation.run('voice-transport-create', () => create());
                if (result.disposition === 'failed') throw result.failure;
                if (result.disposition !== 'applied') return result;
            }

            // Join the room
            this.messageHandler.beginRoomPeerRosterJoin();
            let joinResponse;
            try {
                joinResponse = await operation.wait('join-response', () => normalizeVoiceResponse(operation, this.requestManager.sendRequest('join', {
                    roomId: roomId,
                    displayName: this.stateManager.displayName,
                    rtpCapabilities: this.options.consume ? this.deviceManager.getRtpCapabilities() : undefined
                }), this.options.socket, 'join', this.options.requestOwner));
                if (joinResponse.disposition) return joinResponse;
                operation.commit('joined-room', () => this._handleJoinResponse(joinResponse));
            } catch (error) {
                this.messageHandler.resetRoomPeerRosterJoin();
                throw error;
            }

            return operation.commit('join-complete', () => {
                this.sessionLifecycleState = 'active';
                this.emit('joined', { roomId, response: joinResponse });
                if (this.options.produce && this.options.skipInitialMedia !== true) {
                    this._startInitialMedia();
                }
                return mediaResult('applied', null, this);
            });
    }

    _startInitialMedia() {
        const owner = this._sessionScope.child('initial-media', { stop: () => { this._initialMediaStartupPromise = null; } });
        const task = (async () => {
            try { return await owner.scope.run('initial-media', scope => this._enableInitialMedia(scope)); }
            catch (error) {
                if (!owner.scope.isCancellation(error)) this.options.reportOwnerFailure(Object.freeze({ owner: this.requestOwner, stage: 'initial-media', error }));
            } finally { await owner.retire('initial-media-settled'); }
        })();
        this._initialMediaStartupPromise = task;
        return task;
    }

    _handleJoinResponse(joinResponse) {
        assertExactFields(joinResponse, JOINED_ROOM_ENVELOPE_FIELDS, 'VoiceSession joinedRoom envelope');
        if (joinResponse.event !== 'joinedRoom') {
            throw new Error('[VoiceSession] Join response event must be joinedRoom');
        }
        assertExactFields(joinResponse.data, JOINED_ROOM_DATA_FIELDS, 'VoiceSession joinedRoom data');
        const { roomId, peers, rosterRevision } = joinResponse.data;
        const activeRoomId = (this.stateManager.roomId || '');
        if (!activeRoomId || roomId !== activeRoomId) {
            throw new Error('[VoiceSession] Join response room does not match the active room');
        }
        assertExactRoomPeerRosterDTO({ roomId, rosterRevision, peers }, 'VoiceSession joinedRoom roster');
        const selfPeerId = (this.stateManager.peerId || '');
        if (!selfPeerId || peers.some((peer) => peer.id === selfPeerId)) {
            throw new Error('[VoiceSession] Join response roster must exclude the active self peer');
        }
        // Record the roster returned by the join operation.
        this.logger.client.debug('[VoiceSession] Join response peer roster', {
            roomId: this.stateManager.roomId,
            peerId: this.stateManager.peerId,
            responsePeers: Array.isArray(peers)
                ? peers.map((peer) => ({ id: peer?.id ?? null, userId: peer?.userId ?? null }))
                : null
        });
        const currentAuthenticatedUser = typeof this.options.getCurrentAuthenticatedUser === 'function'
            ? this.options.getCurrentAuthenticatedUser()
            : null;
        const selfAvatarMetadata = this._resolveAvatarMetadata(currentAuthenticatedUser);

        // Add self to peer list
        this.stateManager.addPeer({
            id: this.stateManager.peerId,
            displayName: this.stateManager.displayName,
            userId: selfAvatarMetadata.userId,
            avatarUrl: selfAvatarMetadata.avatarUrl,
            avatarVersion: selfAvatarMetadata.avatarVersion,
            avatarHash: selfAvatarMetadata.avatarHash,
            producers: []
        });

        this.messageHandler.applyRoomPeerRoster({ roomId, rosterRevision, peers }, { source: 'join-response' });
    }

    _findRoomProducerDescriptor(producerId) {
        const normalizedProducerId = (producerId ?? '');
        if (!normalizedProducerId) {
            return null;
        }
        for (const peer of this.stateManager.peers.values()) {
            const producer = Array.isArray(peer?.producers)
                ? peer.producers.find((candidate) => (candidate?.id ?? '') === normalizedProducerId)
                : null;
            if (producer) {
                return producer;
            }
        }
        return null;
    }

    _handleRoomKeysEnded(cause) {
        try {
            this.logger.client.debug('[VoiceSession] Room media keys ended; the voice session closes', {
                roomId: this.stateManager.roomId, mediaRoomId: this.stateManager.mediaRoomId, cause
            });
            this.emit('roomKeysEnded', { roomId: this.stateManager.roomId, cause });
        } finally {
            this.options.closeSession('room-keys-ended');
        }
    }

    async _restoreReplacementWebcamWatch(data) {
        const producerId = (data?.id ?? '');
        const senderDeviceId = (data?.appData?.senderDeviceId ?? '');
        if (
            !producerId ||
            !senderDeviceId ||
            data?.appData?.producerType !== 'webcam' ||
            !this._watchedWebcamSenderDeviceIds.has(senderDeviceId) ||
            this._pendingReplacementWebcamProducerIds.has(producerId)
        ) {
            return;
        }
        this._pendingReplacementWebcamProducerIds.add(producerId);
        try {
            await this.watchWebcam(producerId);
        } finally {
            this._pendingReplacementWebcamProducerIds.delete(producerId);
        }
    }

    async retireProducerFromServer(id) {
        for (const owner of [this.audioProducer, this.videoProducer, this.screenProducer]) {
            const result = await owner.retireProducerFromServer(id);
            if (result.disposition === 'applied' || result.disposition === 'failed') return result;
        }
        const capture = this.options.getCaptureProviderLifecycleOwner();
        const publication = capture?.getLifecycleSnapshot().publication;
        if (publication?.requestOwner === this.requestOwner && publication.provider === 'native-sender') return capture.retireProducerFromServer(id, { expectedPublication: publication });
        return mediaResult('target-gone', 'producer-absent');
    }



    _resolveErrorMessage(error) {
        if (error && typeof error === 'object' && typeof error.message === 'string') {
            const message = error.message.trim();
            if (message) {
                return message;
            }
        }
        if (error === undefined || error === null) {
            return null;
        }
        const message = String(error).trim();
        return message ? message : null;
    }

    async _enableInitialMedia(scope) {
        const microphone = await scope.run('initial-microphone-enable', () => this.audioProducer.enable());
        if (microphone.disposition !== 'applied') return microphone;
        scope.commit('initial-media-microphone', () => {});
        return microphone;
    }

    async enableMic() {
        return await this.audioProducer.enable();
    }

    retryMicrophone() {
        return this.audioProducer.isEnabled() ? this.audioProducer.followCaptureIntent() : this.audioProducer.enable();
    }

    async disableMic() {
        return await this.audioProducer.disable();
    }

    async muteMic() {
        return await this.audioProducer.mute();
    }

    async unmuteMic() {
        return await this.audioProducer.unmute();
    }

    async changeAudioDevice(deviceId) {
        return await this.audioProducer.changeDevice(deviceId);
    }

    async updateMicProcessingSettings(settings) {
        if (!this.audioProducer || typeof this.audioProducer.updateMicProcessingSettings !== 'function') {
            return;
        }
        return await this.audioProducer.updateMicProcessingSettings(settings);
    }

    async enableWebcam() {
        return await this.videoProducer.enable();
    }

    async disableWebcam() {
        return await this.videoProducer.disable();
    }

    async changeWebcam() {
        return await this.videoProducer.changeDevice();
    }

    async changeWebcamResolution() {
        return await this.videoProducer.changeResolution();
    }

    async setWebcamDevice(deviceId) {
        return await this.videoProducer.setDevice(deviceId);
    }

    async setWebcamResolution(resolution) {
        return await this.videoProducer.setResolution(resolution);
    }

    async setWebcamConfiguration(configuration) {
        return await this.videoProducer.setConfiguration(configuration);
    }

    async getWebcamDevices() {
        return await this.videoProducer.getWebcamDevices();
    }

    getWebcamState() {
        return {
            enabled: this.videoProducer.isEnabled(),
            deviceId: this.videoProducer.getSelectedDeviceId(),
            resolution: this.videoProducer.getSelectedResolution()
        };
    }

    setScreenShareEncodingProfile(profile) {
        if (this.screenProducer && typeof this.screenProducer.setScreenShareEncodingProfile === 'function') {
            this.screenProducer.setScreenShareEncodingProfile(profile);
        }
    }

    async enableShare(screenStream, authority) {
        return await this.screenProducer.enable(screenStream, authority);
    }

    startScreenShareRtpTelemetrySnapshots() {
        this.rtpTelemetry.start();
    }

    async disableShare({ expectedOwnership } = {}) {
        this.rtpTelemetry.stop();
        return await this.screenProducer.disable({ expectedOwnership });
    }

    // Consumer methods
    async getConsumers() {
        return this.stateManager.consumers;
    }

    async watchWebcam(producerId) {
        const normalizedProducerId = (producerId ?? '');
        if (!normalizedProducerId) throw new TypeError('watchWebcam requires producerId');
        let owner;
        try { owner = this._sessionScope.child('webcam-watch-command'); }
        catch (error) {
            if (this._sessionScope.isCancellation(error)) return mediaResult('cancelled', 'session-retired');
            throw error;
        }
        const result = await runMediaCommand(owner.scope, 'webcam-watch', async scope => {
            const roomId = this.stateManager.roomId;
            if (!roomId) return mediaResult('target-gone', 'voice-room-absent');
            const producer = this._findRoomProducerDescriptor(normalizedProducerId);
            const answer = await scope.wait('webcam-watch-answer', () => normalizeVoiceResponse(scope, this.requestManager.sendRequest('watchWebcam', {
                roomId, producerId: normalizedProducerId
            }), this.options.socket, 'watchWebcam', this.requestOwner));
            if (answer.disposition) return answer;
            return scope.commit('webcam-watch-publication', () => {
                const senderDeviceId = producer?.appData?.senderDeviceId;
                if (senderDeviceId) this._watchedWebcamSenderDeviceIds.add(senderDeviceId);
                return mediaResult('applied', null, answer);
            });
        }, this.options.reportOwnerFailure);
        await owner.retire('webcam-watch-complete');
        return result;
    }

    // Network and transport methods
    restartIce() {
        return this.transportManager.restartIce();
    }

    // Statistics methods
    async getSendTransportRemoteStats() {
        return await this.transportManager.getSendTransportRemoteStats();
    }

    async getRecvTransportRemoteStats() {
        return await this.transportManager.getRecvTransportRemoteStats();
    }

    async getSendTransportLocalStats() {
        return await this.transportManager.getSendTransportLocalStats();
    }

    async getRecvTransportLocalStats() {
        return await this.transportManager.getRecvTransportLocalStats();
    }

    async getConsumerRemoteStats(consumerId) {
        const request = { consumerId };
        return normalizeRemoteResponse(this.requestManager.sendRequest('getConsumerStats', request), this.options.socket, 'getConsumerStats', this.requestOwner, request);
    }

    async handleMediaEvent(eventName, data) {
        const normalizedEventName = typeof eventName === 'string' ? eventName.trim() : '';
        if (!normalizedEventName) {
            throw new Error('[VoiceSession] handleMediaEvent requires a non-empty eventName');
        }

        this.logger.client.debug('VoiceSession handling media event:', normalizedEventName);
        try {
            const result = await this.messageHandler.handleEvent(normalizedEventName, data);
            if (result?.disposition === 'failed') this._markMediaFault(normalizedEventName, result.failure);
            return result?.disposition ? result : mediaResult('applied');
        } catch (error) {
            if (!this._sessionScope.isCancellation(error)) {
                this.options.reportOwnerFailure({ owner: this.requestOwner, stage: normalizedEventName, error });
                this._markMediaFault(normalizedEventName, error);
                throw error;
            }
            this.logger.client.debug(`[VoiceSession] ${normalizedEventName} consumed by its retired session: ${error.message}`);
            return mediaResult('cancelled', 'session-retired');
        }
    }

    _markMediaFault(eventName, error) {
        if (this.mediaFault || this.isRetiring) return;
        this.mediaFault = Object.freeze({
            source: 'inbound-handler',
            eventName,
            code: typeof error?.code === 'string' ? error.code : null
        });
        this.emit('mediaFault', this.mediaFault);
    }

    // Room management
    async refreshRooms(clientId) {
        return await this.roomDirectoryManager.refreshRooms(this.options.socket, clientId);
    }

    _getRoomData() {
        return {
            roomId: this.stateManager.roomId,
            name: this.stateManager.roomName,
            roomType: this.stateManager.roomType,
            peerId: this.stateManager.peerId
        };
    }

    updateRoom(room, peers) {
        if (this.hiddenRoom) {
            return false;
        }
        if (!this.renderedRoomOwner || typeof this.renderedRoomOwner.updateRoom !== 'function') {
            throw new Error('VoiceSession.updateRoom requires renderedRoomOwner.updateRoom to be available');
        }
        return this.renderedRoomOwner.updateRoom(
            room,
            this.getPeerRenderSnapshot(peers),
            Object.freeze({
                source: 'voice-session-render-authority-v2',
                requestOwner: this.requestOwner,
                roomId: this.roomId,
                connectionGeneration: this.options.connectionGeneration
            })
        );
    }

    // State getters (clean interface, no underscores)
    get roomId() { return this.stateManager.roomId; }
    get mediaRoomId() { return this.stateManager.mediaRoomId; }
    get roomName() { return this.stateManager.roomName; }
    get roomType() { return this.stateManager.roomType; }
    get peerId() { return this.stateManager.peerId; }
    get displayName() { return this.stateManager.displayName; }
    get closed() { return this.stateManager.closed; }
    get peers() { return this.stateManager.peers; }
    get consumers() { return this.stateManager.consumers; }
    get micProducer() { return this.audioProducer.micProducer; }
    get webcamProducer() { return this.videoProducer.webcamProducer; }
    get isScreenSharing() { return this.screenProducer.isScreenSharing; }


    // Close and cleanup
    close(reason = 'voice-session-close') { return this.options.closeSession(reason); }



    getRetirementObservation() { return this.options.getRetirementView(); }

    _stopLocalMedia() {
        const failures = [];
        const stop = action => { try { action(); } catch (error) { failures.push(error); } };
        for (const manager of [this.audioProducer, this.videoProducer, this.audioConsumer, this.videoConsumer, this.screenProducer]) {
            if (manager) stop(() => manager.stopMedia());
        }
        if (this.rtpTelemetry) stop(() => this.rtpTelemetry.stop());
        if (failures.length) throw new AggregateError(failures, 'Voice local media stop failed');
    }

    getDebugInfo() {
        return {
            roomInfo: this.stateManager.getCurrentState(),
            deviceInfo: this.deviceManager.getDebugInfo(),
            transportInfo: {
                hasSendTransport: !!this.transportManager.sendTransport,
                hasRecvTransport: !!this.transportManager.recvTransport
            },
            producerInfo: {
                audio: this.audioProducer.getDebugInfo(),
                video: this.videoProducer.getDebugInfo(),
                screen: this.screenProducer.getDebugInfo()
            },
            consumerInfo: {
                audio: this.audioConsumer.getDebugInfo(),
                video: this.videoConsumer.getDebugInfo(),
            },
            messagingInfo: {
                messageHandler: this.messageHandler.getDebugInfo(),
                requestManager: this.requestManager.getDebugInfo()
            },
            uiInfo: {
                peerUIManager: this.peerUIManager.getDebugInfo(),
                renderedRoomOwner: this.renderedRoomOwner.getDebugInfo()
            },
            multiRoomInfo: {
                multiRoomManager: this.multiRoomManager.getMembershipSummary()
            },
            watcherRosterInfo: this.watcherRoster.getDebugInfo()
        };
    }

    // Ghost peer functionality for cross-room screen viewing (direct access to MultiRoomManager)
    async stopWatchingProducer(producerId) {
        return await this.multiRoomManager.stopWatchingProducer(producerId);
    }

    isWatchingProducer(producerId) {
        return this.multiRoomManager.isWatchingProducer(producerId);
    }

    getWatchedProducersForRoom(roomId) {
        return this.multiRoomManager.getWatchedProducersForRoom(roomId);
    }

    isWatchingAnyInRoom(roomId) {
        return this.multiRoomManager.isWatchingAnyInRoom(roomId);
    }

    // Send request with automatic request ID handling
    async sendRequest(message, data, timeout) {
        return await this.requestManager.sendRequest(message, data, timeout);
    }

    // State and access methods that don't delegate (keep direct access)
    getActiveVoiceRoom() {
        return this.multiRoomManager.getActiveVoiceRoom();
    }

    isInVoiceRoom(roomId = null) {
        return !this._sessionScope.retired && (roomId === null || this.stateManager.roomId === roomId);
    }

}

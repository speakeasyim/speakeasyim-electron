import { mediaResult } from './voiceOwnerResults.js';
import { claimOwnerFailureReport } from '../client-v2/shared/createOwnerScope.js';
import {
    attachRealtimeSession,
    getMultiRoomManager as getMediaMultiRoomManager,
    getRealtimeSession as getMediaRealtimeSession,
    getScreenWatchManager,
    setActiveVoiceSession as setMediaActiveVoiceSession
} from './mediaRuntimeManagers.js';
import {
    getClientV2RoomDirectoryState,
    getRoomRuntimeContext
} from './roomRuntimeState.js';
import { socketMessages } from '../client-v2/runtime/socketRuntime.js';
import { AuthenticatedAssetPath } from '../utils/AuthenticatedAssetPath.js';
import { MicProcessingConfig } from '../audio/MicProcessingConfig.js';
import * as ScreenShareEncodingConfig from '../capture/ScreenShareEncodingConfig.js';
import { RealtimeSession } from './RealtimeSession.js';
import { VoiceSession } from './VoiceSession.js';
import { RequestManager } from './messaging/RequestManager.js';
import { StateManager } from './core/StateManager.js';
import { DeviceManager } from './core/DeviceManager.js';
import { TransportManager } from './core/TransportManager.js';
import { AudioProducer } from './producers/AudioProducer.js';
import { VideoProducer } from './producers/VideoProducer.js';
import { ScreenProducer } from './producers/ScreenProducer.js';
import { AudioConsumer } from './consumers/AudioConsumer.js';
import { VideoConsumer } from './consumers/VideoConsumer.js';
import { MessageHandler } from './messaging/MessageHandler.js';
import { PeerUIManager } from './ui/PeerUIManager.js';

const joinRoomDomCache = new Map();

function requireRuntimeManager(manager, label, methodName) {
    if (!manager || typeof manager[methodName] !== 'function') {
        throw new Error(`[VoiceRoomCommands] ${label}.${methodName} is required`);
    }
    return manager;
}

function _getRoomDirectoryManagerForRefresh() {
    const roomDirectoryManager = requireRuntimeManager(
        getRoomRuntimeContext().getRoomDirectoryManager(),
        'RoomDirectoryManager',
        'refreshRooms'
    );
    requireRuntimeManager(
        roomDirectoryManager,
        'RoomDirectoryManager',
        'createRoomRefreshOperationLease'
    );
    requireRuntimeManager(
        roomDirectoryManager,
        'RoomDirectoryManager',
        'assertRoomRefreshOperationLease'
    );
    return roomDirectoryManager;
}

function _assertVoiceJoinAuthority(roomDirectoryManager, commandIntent, roomRefreshOperationLease, operation, realtimeSession) {
    if (getMediaRealtimeSession() !== realtimeSession || !realtimeSession.assertVoiceCommandIntent(commandIntent, operation)) return false;
    roomDirectoryManager.assertRoomRefreshOperationLease(roomRefreshOperationLease, operation);
    return true;
}

function createMediaEngineOwner() {
    return Object.freeze({
        source: 'client-v2-media-engine-owner',
        RealtimeSession,
        VoiceSession,
        RequestManager,
        StateManager,
        DeviceManager,
        TransportManager,
        AudioProducer,
        VideoProducer,
        ScreenProducer,
        AudioConsumer,
        VideoConsumer,
        MessageHandler,
        MicProcessingConfig,
        ScreenShareEncodingConfig
    });
}

function createDiagnosticsOwner() {
    return Object.freeze({
        source: 'client-v2-diagnostics-owner',
        PeerUIManager,
        AuthenticatedAssetPath
    });
}

const mediaEngineOwner = createMediaEngineOwner();
const diagnosticsOwner = createDiagnosticsOwner();

const realtimeRuntimeBindings = new WeakMap();

function _captureRuntimeBinding() {
    const context = getRoomRuntimeContext();
    const capturedContext = { ...context };
    for (const name of [
        'getSocketIngressDispatcher', 'getUserVolumeManager', 'getMediaEncryptionManager',
        'getMediaTransformController', 'getSharedMicManager', 'getMuteManager',
        'getLoopbackManager', 'getElectronBridge', 'getPeerUIManager',
        'getRoomDirectoryManager', 'getRenderedRoomOwner', 'getTabManager',
        'getChatUI', 'getDiagnosticsPanel', 'getCaptureProviderLifecycleOwner'
    ]) {
        requireRuntimeManager(context, 'RoomRuntimeContext', name);
        const owner = context[name]();
        capturedContext[name] = () => owner;
    }
    for (const name of [
        'getConnectionSocket', 'getConnectionGeneration', 'getClientId',
        'getActiveServerProfileId', 'isSocketOpen', 'dispatchGlobalEvent',
        'addGlobalEventListener', 'removeGlobalEventListener', 'createCustomEvent',
        'getCurrentAuthenticatedUser', 'getSelectedAudioOutputDeviceId',
        'getScreenSharePolicyState', 'createRemoteStreamElement'
    ]) {
        requireRuntimeManager(context, 'RoomRuntimeContext', name);
        capturedContext[name] = context[name].bind(context);
    }
    requireRuntimeManager(context, 'RoomRuntimeContext', 'bindRealtimeSession');
    return Object.freeze({
        context: Object.freeze(capturedContext),
        multiRoomManager: getMediaMultiRoomManager(),
        screenWatchManager: getScreenWatchManager(),
        bindRealtimeSession: context.bindRealtimeSession.bind(context)
    });
}

function _assertRuntimeCommandAuthority(runtimeBinding, realtimeSession, voiceSession) {
    if (!voiceSession || voiceSession.isRetiring
        || getMediaRealtimeSession() !== realtimeSession
        || realtimeRuntimeBindings.get(realtimeSession) !== runtimeBinding
        || realtimeSession.getActiveVoiceSession() !== voiceSession) {
        return false;
    }
    return true;
}


function _validateSocketMessages(socketMessages) {
    if (
        !socketMessages
        || typeof socketMessages.sendSocketMessage !== 'function'
        || typeof socketMessages.retireSocketRequests !== 'function'
        || typeof socketMessages.clearSocketCallbacksByOwner !== 'function'
    ) {
        throw new Error('Client V2 socketMessages service is not available');
    }
    return socketMessages;
}

function _getLoadedSocketMessages() {
    return _validateSocketMessages(socketMessages);
}

function _getLoadedAuthenticatedAssetPath() {
    const authenticatedAssetPath = diagnosticsOwner.AuthenticatedAssetPath;
    if (!authenticatedAssetPath || typeof authenticatedAssetPath.normalizeUserAvatarAssetPath !== 'function') {
        throw new Error('AuthenticatedAssetPath module has not loaded');
    }
    return authenticatedAssetPath;
}

function _validateMicProcessingConfig(micProcessingConfig) {
    if (!micProcessingConfig || typeof micProcessingConfig.normalizeMicProcessingConfig !== 'function') {
        throw new Error('MicProcessingConfig module has not loaded');
    }
    return micProcessingConfig;
}

function _getMicProcessingConfig() {
    return _validateMicProcessingConfig(mediaEngineOwner.MicProcessingConfig);
}

function _getLoadedMicProcessingConfig() {
    return _validateMicProcessingConfig(mediaEngineOwner.MicProcessingConfig);
}

function _validateScreenShareEncodingConfig(screenShareEncodingConfig) {
    if (
        !screenShareEncodingConfig
        || typeof screenShareEncodingConfig.resolveScreenShareEncodingSettings !== 'function'
        || typeof screenShareEncodingConfig.deriveAvailableVideoLayersFromEncodings !== 'function'
    ) {
        throw new Error('ScreenShareEncodingConfig module has not loaded');
    }
    return screenShareEncodingConfig;
}

function _getScreenShareEncodingConfig() {
    return _validateScreenShareEncodingConfig(mediaEngineOwner.ScreenShareEncodingConfig);
}

function _getLoadedScreenShareEncodingConfig() {
    return _validateScreenShareEncodingConfig(mediaEngineOwner.ScreenShareEncodingConfig);
}

function _getLoadedRequestManager() {
    if (typeof mediaEngineOwner.RequestManager !== 'function') {
        throw new Error('RequestManager module did not export RequestManager');
    }
    return mediaEngineOwner.RequestManager;
}

function _getLoadedStateManager() {
    if (typeof mediaEngineOwner.StateManager !== 'function') {
        throw new Error('StateManager module did not export StateManager');
    }
    return mediaEngineOwner.StateManager;
}

function _getLoadedDeviceManager() {
    if (typeof mediaEngineOwner.DeviceManager !== 'function') {
        throw new Error('DeviceManager module did not export DeviceManager');
    }
    return mediaEngineOwner.DeviceManager;
}

function _getLoadedTransportManager() {
    if (typeof mediaEngineOwner.TransportManager !== 'function') {
        throw new Error('TransportManager module did not export TransportManager');
    }
    return mediaEngineOwner.TransportManager;
}

function _getLoadedAudioProducer() {
    if (typeof mediaEngineOwner.AudioProducer !== 'function') {
        throw new Error('AudioProducer module did not export AudioProducer');
    }
    return mediaEngineOwner.AudioProducer;
}

function _getLoadedVideoProducer() {
    if (typeof mediaEngineOwner.VideoProducer !== 'function') {
        throw new Error('VideoProducer module did not export VideoProducer');
    }
    return mediaEngineOwner.VideoProducer;
}

function _getLoadedScreenProducer() {
    if (typeof mediaEngineOwner.ScreenProducer !== 'function') {
        throw new Error('ScreenProducer module did not export ScreenProducer');
    }
    return mediaEngineOwner.ScreenProducer;
}

function _getLoadedAudioConsumer() {
    if (typeof mediaEngineOwner.AudioConsumer !== 'function') {
        throw new Error('AudioConsumer module did not export AudioConsumer');
    }
    return mediaEngineOwner.AudioConsumer;
}

function _getLoadedVideoConsumer() {
    if (typeof mediaEngineOwner.VideoConsumer !== 'function') {
        throw new Error('VideoConsumer module did not export VideoConsumer');
    }
    return mediaEngineOwner.VideoConsumer;
}


function _getLoadedMessageHandler() {
    if (typeof mediaEngineOwner.MessageHandler !== 'function') {
        throw new Error('MessageHandler module did not export MessageHandler');
    }
    return mediaEngineOwner.MessageHandler;
}

function _getLoadedPeerUIManager() {
    if (typeof diagnosticsOwner.PeerUIManager !== 'function') {
        throw new Error('PeerUIManager module did not export PeerUIManager');
    }
    return diagnosticsOwner.PeerUIManager;
}

function _parseFeaturePreference(rawValue, defaultEnabled = true) {
    if (rawValue === null || rawValue === undefined) {
        return defaultEnabled;
    }
    if (typeof rawValue === 'boolean') {
        return rawValue;
    }

    const normalized = String(rawValue).trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'disabled') {
        return false;
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'enabled') {
        return true;
    }
    return defaultEnabled;
}

function _getJoinRoomDomRef(cacheKey, resolver) {
    const cachedRef = joinRoomDomCache.get(cacheKey);
    if (cachedRef && cachedRef.isConnected !== false) {
        return cachedRef;
    }

    const resolvedRef = resolver();
    if (resolvedRef) {
        joinRoomDomCache.set(cacheKey, resolvedRef);
    } else {
        joinRoomDomCache.delete(cacheKey);
    }

    return resolvedRef || null;
}

function _setJoinRoomDomRef(cacheKey, value) {
    if (value) {
        joinRoomDomCache.set(cacheKey, value);
    } else {
        joinRoomDomCache.delete(cacheKey);
    }
    return value || null;
}

function _getJoinRoomDomRefs() {
    return {
        audioInput: _getJoinRoomDomRef('audioInput', () => document.getElementById('audioInput')),
        userDisplayName: _getJoinRoomDomRef('userDisplayName', () => document.getElementById('userDisplayName')),
        chatTabButton: _getJoinRoomDomRef(
            'chatTabButton',
            () => document.querySelector('.tab-button[data-tab="chatTab"]')
        )
    };
}

function _findRoomDataById(roomId) {
    return getClientV2RoomDirectoryState().findRoomById(roomId);
}

function _resolveJoinRoomDisplayName(domRefs) {
    if (domRefs.userDisplayName?.textContent) {
        return domRefs.userDisplayName.textContent;
    }
    return 'Guest';
}

async function _loadJoinRoomPreferences(scope, roomRuntimeContext) {
    let micProcessingOptions = {
        enabled: true,
        mode: 'dtln-optimized',
        preset: 'high',
        advancedBlend: null,
        inputGain: 0,
        outputVolume: 100
    };
    let screenShareWatcherRosterEnabled = true;
    let screenShareWatcherNotificationsEnabled = true;
    let autoExpandSingleWatchedShareEnabled = true;

    try {
        const electronBridge = roomRuntimeContext.getElectronBridge();
        if (!electronBridge || typeof electronBridge.getAllPreferences !== 'function') {
            throw new Error('[VoiceRoomCommands] Electron preferences bridge is required');
        }
        const prefs = await scope.wait('voice-preferences', () => electronBridge.getAllPreferences());
        const preferredMode = typeof prefs['features.audioProcessing.mode'] === 'string'
            ? prefs['features.audioProcessing.mode']
            : micProcessingOptions.mode;
        const rawOptions = {
            enabled: preferredMode !== 'raw',
            mode: preferredMode,
            preset: prefs['features.audioProcessing.preset'],
            advancedBlend: prefs['features.audioProcessing.useAdvancedBlend'] ? prefs['features.audioProcessing.advancedBlend'] : null,
            inputGain: prefs['features.audioProcessing.inputGain'],
            outputVolume: prefs['features.audioProcessing.outputVolume']
        };
        micProcessingOptions = _getMicProcessingConfig().normalizeMicProcessingConfig(rawOptions);
        screenShareWatcherRosterEnabled = _parseFeaturePreference(prefs['features.screenShareWatcherRoster'], true);
        screenShareWatcherNotificationsEnabled = _parseFeaturePreference(
            prefs['features.screenShareWatcherNotifications'],
            true
        );
        autoExpandSingleWatchedShareEnabled = _parseFeaturePreference(
            prefs['features.autoExpandSingleWatchedShare'],
            true
        );
    } catch (error) {
        throw error;
    }

    return {
        micProcessingOptions,
        screenShareWatcherRosterEnabled,
        screenShareWatcherNotificationsEnabled,
        autoExpandSingleWatchedShareEnabled
    };
}

function _resolveRoomType(roomId, roomData) {
    const roomType = String(roomData?.roomType || '').trim().toLowerCase();
    if (!roomType) {
        throw new Error(`[VoiceRoomCommands] Room ${roomId} is missing canonical roomType`);
    }
    return roomType;
}

function _resolveMediaRoomIdForJoin(roomId, joinOptions = {}) {
    const mediaRoomId = typeof joinOptions.mediaRoomId === 'string'
        ? joinOptions.mediaRoomId
        : '';
    if (joinOptions.hiddenRoom === true) {
        if (!mediaRoomId) {
            throw new Error(`[VoiceRoomCommands] Hidden room ${roomId} requires explicit mediaRoomId`);
        }
        return mediaRoomId;
    }
    if (mediaRoomId && mediaRoomId !== roomId) {
        throw new Error(`[VoiceRoomCommands] Non-hidden room ${roomId} cannot override mediaRoomId`);
    }
    return roomId;
}

async function _ensureCanonicalRoomDataForJoin(
    socket,
    clientId,
    roomId,
    joinOptions,
    roomDirectoryManager,
    roomRefreshOperationLease,
    commandIntent,
    realtimeSession
) {
    if (joinOptions.hiddenRoom === true) {
        if (!_assertVoiceJoinAuthority(
            roomDirectoryManager,
            commandIntent,
            roomRefreshOperationLease,
            'hidden-room lookup', realtimeSession
        )) return mediaResult('cancelled', 'superseded');
        return mediaResult('applied');
    }

    await _refreshRooms(roomDirectoryManager, socket, clientId, {
        operationLease: roomRefreshOperationLease
    });
    if (!_assertVoiceJoinAuthority(
        roomDirectoryManager,
        commandIntent,
        roomRefreshOperationLease,
        'canonical room lookup', realtimeSession
    )) return mediaResult('cancelled', 'superseded');

    const refreshedRoomData = _findRoomDataById(roomId);
    if (!refreshedRoomData) {
        return mediaResult('target-gone', 'room-not-in-directory');
    }

    return mediaResult('applied', null, refreshedRoomData);
}

function _setActiveVoiceSession(runtimeBinding, realtimeSession, activeVoiceSession) {
    if (getMediaRealtimeSession() !== realtimeSession) return;
    const nextActiveVoiceSession = setMediaActiveVoiceSession(activeVoiceSession, realtimeSession);
    const socketIngressDispatcher = requireRuntimeManager(
        runtimeBinding.context.getSocketIngressDispatcher(),
        'SocketIngressDispatcher',
        'setActiveVoiceSession'
    );
    socketIngressDispatcher.setActiveVoiceSession(nextActiveVoiceSession);
    runtimeBinding.multiRoomManager?.setActiveVoiceSession?.(nextActiveVoiceSession);
}

function _createVoiceSessionFactoryConfig(runtimeBinding, realtimeSession, getVoiceSession, {
    roomId,
    mediaRoomId,
    roomName,
    roomType,
    clientId,
    socket,
    requestOwner,
    connectionGeneration,
    connectionLease,
    sessionScope,
    closeSession,
    bindSessionStop,
    reportOwnerFailure,
    registerRemoteResource,
    getRetirementView,
    hiddenRoom = false,
    displayName,
    audioInputDeviceId,
    micProcessingOptions,
    skipInitialMedia = false,
    screenShareWatcherRosterEnabled,
    screenShareWatcherNotificationsEnabled,
    autoExpandSingleWatchedShareEnabled
}) {
    const getAuthenticatedAssetPath = () => _getLoadedAuthenticatedAssetPath();
    const roomRuntimeContext = runtimeBinding.context;
    if (!Number.isSafeInteger(connectionGeneration) || !connectionLease || !sessionScope) throw new TypeError('Voice factory requires captured connection authority');
    return {
        logger: roomRuntimeContext.logger,
        roomId,
        mediaRoomId,
        roomName,
        roomType,
        peerId: clientId,
        displayName,
        handlerName: null,
        forceTcp: false,
        produce: true,
        consume: true,
        skipInitialMedia,
        audioInputDeviceId,
        enableWebcamLayers: true,
        enableSharingLayers: true,
        webcamScalabilityMode: 'L3T3_KEY',
        sharingScalabilityMode: 'L3T3',
        numSimulcastStreams: 3,
        forceVP8: false,
        forceH264: false,
        forceVP9: false,
        consumerReplicas: 0,
        socket,
        requestOwner,
        connectionGeneration,
        connectionLease,
        sessionScope,
        closeSession,
        bindSessionStop,
        reportOwnerFailure,
        registerRemoteResource,
        getRetirementView,
        hiddenRoom,
        socketRequest: (event, data, timeoutMs) => _getLoadedSocketMessages()
            .sendSocketMessage(socket, { event, data }, { owner: requestOwner, timeoutMs }),
        getPendingRequestSnapshot: () => _getLoadedSocketMessages()
            .getSocketCallbackDebugSnapshot()
            .filter((callback) => callback.owner === requestOwner),
        multiRoomManager: runtimeBinding.multiRoomManager,
        isSocketOpen: (targetSocket) => roomRuntimeContext.isSocketOpen(targetSocket),
        applyScreenSharePolicy: (screenSharePolicy) => {
            if (!screenSharePolicy || typeof screenSharePolicy !== 'object') {
                return;
            }
            const snapshot = roomRuntimeContext.getScreenSharePolicyState().applyScreenSharePolicy(screenSharePolicy, {
                screenShareBitrateCap: Boolean(screenSharePolicy.enabled)
            });
            roomRuntimeContext.dispatchGlobalEvent(roomRuntimeContext.createCustomEvent('screen-share-bitrate-policy', {
                detail: snapshot.screenSharePolicy
            }));
        },
        getUserVolumeManager: () => roomRuntimeContext.getUserVolumeManager(),
        getActiveServerProfileId: () => roomRuntimeContext.getActiveServerProfileId(),
        getMediaEncryptionManager: () => roomRuntimeContext.getMediaEncryptionManager(),
        getMediaTransformController: () => roomRuntimeContext.getMediaTransformController(),
        getSharedMicManager: () => roomRuntimeContext.getSharedMicManager(),
        getDesiredMicMuted: () => {
            return roomRuntimeContext.getMuteManager()?.isEffectiveMuteIntended?.() === true;
        },
        getLoopbackMuteRequested: () => {
            return roomRuntimeContext.getLoopbackManager()?.isVoiceChatMuteRequested?.() === true;
        },
        getMicProcessingConfigApi: () => _getLoadedMicProcessingConfig(),
        getScreenShareEncodingConfigApi: () => _getLoadedScreenShareEncodingConfig(),
        createRemoteStreamElement: (label, producerId) => {
            return roomRuntimeContext.createRemoteStreamElement(label, producerId);
        },
        getSelectedAudioOutput: () => roomRuntimeContext.getSelectedAudioOutputDeviceId(),
        electronBridge: roomRuntimeContext.getElectronBridge(),
        getScreenWatchManager: () => runtimeBinding.screenWatchManager,
        sharedPeerUIManager: roomRuntimeContext.getPeerUIManager(),
        sharedRoomDirectoryManager: roomRuntimeContext.getRoomDirectoryManager(),
        sharedRenderedRoomOwner: roomRuntimeContext.getRenderedRoomOwner(),
        getTabManager: () => roomRuntimeContext.getTabManager(),
        getChatUI: () => roomRuntimeContext.getChatUI(),
        getCurrentAuthenticatedUser: () => roomRuntimeContext.getCurrentAuthenticatedUser(),
        getDiagnosticsPanel: () => roomRuntimeContext.getDiagnosticsPanel(),
        getCaptureTelemetryCollector: () => (
            roomRuntimeContext.getCaptureProviderLifecycleOwner()?.getTelemetryCollector() || null
        ),
        getCaptureProviderLifecycleOwner: () => roomRuntimeContext.getCaptureProviderLifecycleOwner(),
        getAuthenticatedAssetPath,
        createRequestManager: (dependencies) => {
            const RequestManager = _getLoadedRequestManager();
            return new RequestManager(dependencies);
        },
        createStateManager: (dependencies) => {
            const StateManager = _getLoadedStateManager();
            return new StateManager(dependencies);
        },
        createDeviceManager: (dependencies) => {
            const DeviceManager = _getLoadedDeviceManager();
            return new DeviceManager(dependencies);
        },
        createTransportManager: (dependencies) => {
            const TransportManager = _getLoadedTransportManager();
            return new TransportManager(dependencies);
        },
        createAudioProducer: (dependencies) => {
            const AudioProducer = _getLoadedAudioProducer();
            return new AudioProducer(dependencies);
        },
        createVideoProducer: (dependencies) => {
            const VideoProducer = _getLoadedVideoProducer();
            return new VideoProducer(dependencies);
        },
        createScreenProducer: (dependencies) => {
            const ScreenProducer = _getLoadedScreenProducer();
            return new ScreenProducer(dependencies);
        },
        createAudioConsumer: (dependencies) => {
            const AudioConsumer = _getLoadedAudioConsumer();
            return new AudioConsumer(dependencies);
        },
        createVideoConsumer: (dependencies) => {
            const VideoConsumer = _getLoadedVideoConsumer();
            return new VideoConsumer(dependencies);
        },
        createMessageHandler: (dependencies) => {
            const MessageHandler = _getLoadedMessageHandler();
            return new MessageHandler(dependencies);
        },
        createPeerUIManager: (dependencies) => {
            const PeerUIManager = _getLoadedPeerUIManager();
            return new PeerUIManager(dependencies);
        },
        dispatchClientEvent: (event) => {
            roomRuntimeContext.dispatchGlobalEvent(event);
        },
        addGlobalEventListener: (eventName, handler, optionsArg) => {
            roomRuntimeContext.addGlobalEventListener(eventName, handler, optionsArg);
        },
        removeGlobalEventListener: (eventName, handler, optionsArg) => {
            roomRuntimeContext.removeGlobalEventListener(eventName, handler, optionsArg);
        },
        joinVoiceRoom: async (targetSocket, targetClientId, targetRoomId, targetRoomName, targetJoinOptions = {}) => {
            if (!_assertRuntimeCommandAuthority(runtimeBinding, realtimeSession, getVoiceSession())) {
                return realtimeSession.sessionCommandResult(getVoiceSession(), 'join', 'cancelled', 'original-session-retired');
            }
            return await joinVoiceRoom(targetSocket, targetClientId, targetRoomId, targetRoomName, targetJoinOptions);
        },
        leaveCurrentRoom: async () => {
            if (!_assertRuntimeCommandAuthority(runtimeBinding, realtimeSession, getVoiceSession())) {
                return realtimeSession.sessionCommandResult(getVoiceSession(), 'leave', 'cancelled', 'original-session-retired');
            }
            return await leaveCurrentVoiceRoom();
        },
        micProcessing: micProcessingOptions,
        screenShareWatcherRosterEnabled,
        screenShareWatcherNotificationsEnabled,
        autoExpandSingleWatchedShareEnabled
    };
}

export function initializeRealtimeSessionOwner() {
    if (getMediaRealtimeSession()) {
        throw new Error('RealtimeSession owner is already initialized');
    }

    if (typeof mediaEngineOwner.RealtimeSession !== 'function') {
        throw new Error('RealtimeSession module did not export RealtimeSession');
    }
    if (typeof mediaEngineOwner.VoiceSession !== 'function') {
        throw new Error('VoiceSession module did not export VoiceSession');
    }

    const runtimeBinding = _captureRuntimeBinding();
    const roomRuntimeContext = runtimeBinding.context;
    const realtimeSession = new mediaEngineOwner.RealtimeSession({
        logger: roomRuntimeContext.logger,
        getSocket: () => roomRuntimeContext.getConnectionSocket(),
        getConnectionGeneration: () => roomRuntimeContext.getConnectionGeneration(),
        getClientId: () => roomRuntimeContext.getClientId(),
        getScreenWatchManager: () => runtimeBinding.screenWatchManager,
        getMultiRoomManager: () => runtimeBinding.multiRoomManager,
        createVoiceSession: (sessionConfig) => {
            let voiceSession;
            voiceSession = new mediaEngineOwner.VoiceSession(
                _createVoiceSessionFactoryConfig(runtimeBinding, realtimeSession, () => voiceSession, sessionConfig)
            );
            return voiceSession;
        },
        registerVoiceCommandRoomOperation: input => roomRuntimeContext.getMediaEncryptionManager().registerRoomOperation(input),
        captureConnectionLease: generation => roomRuntimeContext.getSocketIngressDispatcher().getClientV2SocketGateway().captureConnectionLease(generation),
        assertConnectionLease: (lease, stage) => roomRuntimeContext.getSocketIngressDispatcher().getClientV2SocketGateway().assertConnectionLease(lease, stage),
        createPeerCloseSender: ({ socket, roomId, requestOwner }) => timeoutMs => _getLoadedSocketMessages().sendSocketMessage(
            socket, { event: 'closePeer', data: { roomId } }, { owner: `${requestOwner}:peer-close`, timeoutMs }),
        beginStopScreenShareCapture: (options) => {
            const captureProviderLifecycleOwner = requireRuntimeManager(
                roomRuntimeContext.getCaptureProviderLifecycleOwner(),
                'CaptureProviderLifecycleOwner',
                'stopCapture'
            );
            return captureProviderLifecycleOwner.beginStopCapture(options);
        },
        getScreenSharePublication: () => roomRuntimeContext.getCaptureProviderLifecycleOwner().getLifecycleSnapshot().publication,
        setActiveVoiceSession: (session) => _setActiveVoiceSession(runtimeBinding, realtimeSession, session),
        dispatchGlobalEvent: (event) => {
            if (getMediaRealtimeSession() === realtimeSession) roomRuntimeContext.dispatchGlobalEvent(event);
        },
        isSocketOpen: (socket) => {
            return roomRuntimeContext.isSocketOpen(socket);
        }
    });

    realtimeRuntimeBindings.set(realtimeSession, runtimeBinding);
    runtimeBinding.bindRealtimeSession(realtimeSession);
    return attachRealtimeSession(realtimeSession);
}

function _requireRealtimeSessionOwner() {
    const realtimeSession = getMediaRealtimeSession();
    if (!realtimeSession) throw new Error('RealtimeSession owner is not initialized');
    return realtimeSession;
}

function cleanupVoiceDiagnostics(sharedMicManager, reason, logger) {
    if (!sharedMicManager) return;
    const report = error => {
        if (claimOwnerFailureReport(error)) logger.client.error('Voice diagnostic cleanup failed', error);
    };
    try { sharedMicManager.cleanupAudioQualityDiagnosticResources(reason).catch(report); }
    catch (error) { report(error); }
}

async function retireCurrentVoiceRoom(reason) {
    const realtimeSession = _requireRealtimeSessionOwner();
    const context = getRoomRuntimeContext();
    const result = await realtimeSession.clearActiveVoiceSession({ reason });
    cleanupVoiceDiagnostics(context.getSharedMicManager(), reason, context.logger);
    return result;
}

export async function retireCurrentVoiceRoomForAccessLoss({ reason }) {
    if (typeof reason !== 'string' || !reason.trim()) throw new TypeError('Voice retirement requires reason');
    const realtimeSession = _requireRealtimeSessionOwner();
    const context = getRoomRuntimeContext();
    const retired = await realtimeSession.retireVoiceForAccessLoss({
        reason
    });
    if (retired.disposition !== 'already-retired') cleanupVoiceDiagnostics(context.getSharedMicManager(), reason, context.logger);
    return retired;
}

export async function leaveCurrentVoiceRoom() {
    const roomRuntimeContext = getRoomRuntimeContext();
    const socket = roomRuntimeContext.getConnectionSocket();
    const clientId = roomRuntimeContext.getClientId();
    const roomDirectoryManager = _getRoomDirectoryManagerForRefresh();
    const realtimeSession = _requireRealtimeSessionOwner();
    const retirement = retireCurrentVoiceRoom('voice-room-leave');
    const connection = roomRuntimeContext.isSocketOpen(socket) && clientId
        ? realtimeSession.captureConnectionLease(realtimeSession.getConnectionGeneration()) : null;
    const result = await retirement;

    if (getMediaRealtimeSession() === realtimeSession && connection && !connection.retired) {
        _refreshRooms(roomDirectoryManager, socket, clientId).catch(error => {
            if (roomDirectoryManager.isRoomRefreshCancellation(error)) return mediaResult('cancelled', 'directory-retired');
            if (socketMessages.isConnectionCancellation(error, socket) || socketMessages.isSocketCallbackCancellation(error, { socket, owner: 'room-directory' })) return mediaResult('cancelled', 'directory-retired');
            roomRuntimeContext.logger.client.error('Voice directory refresh failed', error);
            return mediaResult('failed', 'directory-refresh-failed', null, error);
        });
    }
    return result;
}

export async function refreshRooms(socket, clientId, options = {}) {
    return await _refreshRooms(_getRoomDirectoryManagerForRefresh(), socket, clientId, options);
}

async function _refreshRooms(roomDirectoryManager, socket, clientId, options = {}) {
    const operationLease = options.operationLease === undefined
        ? roomDirectoryManager.createRoomRefreshOperationLease(socket, clientId)
        : options.operationLease;
    roomDirectoryManager.assertRoomRefreshOperationLease(
        operationLease,
        'VoiceRoomCommands.refreshRooms start'
    );

    const result = await roomDirectoryManager.refreshRooms(socket, clientId, {
        ...options,
        operationLease
    });
    roomDirectoryManager.assertRoomRefreshOperationLease(
        operationLease,
        'VoiceRoomCommands.refreshRooms completion'
    );

    return result;
}

export async function joinVoiceRoom(socket, clientId, roomId, roomName, joinOptions = {}) {
    const realtime = _requireRealtimeSessionOwner();
    const commandIntent = realtime.issueVoiceCommandIntent('join', { mediaRoomId: _resolveMediaRoomIdForJoin(roomId, joinOptions) });
    if (!commandIntent.owner) return realtime.commandResult(commandIntent, 'refused', 'connection-unavailable');
    try { return await _joinVoiceRoom(socket, clientId, roomId, roomName, joinOptions, commandIntent, realtime, getRoomRuntimeContext()); }
    catch (error) {
        if (commandIntent.owner.scope.isCancellation(error)) return realtime.commandResult(commandIntent, 'cancelled', 'superseded');
        return realtime.commandFailure(commandIntent, error);
    } finally { await realtime.completeVoiceCommand(commandIntent); }
}

async function _joinVoiceRoom(socket, clientId, roomId, roomName, joinOptions, commandIntent, realtimeSession, roomRuntimeContext) {

    if (!roomRuntimeContext.isSocketOpen(socket)) {
        return realtimeSession.commandResult(commandIntent, 'refused', 'connection-unavailable');
    }
    if (!clientId) {
        return realtimeSession.commandResult(commandIntent, 'refused', 'identity-unavailable');
    }
    if (!roomId || !roomName) {
        throw new Error('Missing room parameters');
    }

    const roomDirectoryManager = _getRoomDirectoryManagerForRefresh();
    const roomRefreshOperationLease = roomDirectoryManager.createRoomRefreshOperationLease(
        socket,
        clientId
    );
    await _getScreenShareEncodingConfig();
    if (!_assertVoiceJoinAuthority(
        roomDirectoryManager,
        commandIntent,
        roomRefreshOperationLease,
        'screen-share encoding readiness', realtimeSession
    )) return realtimeSession.commandResult(commandIntent, 'cancelled', 'superseded');

    const domRefs = _getJoinRoomDomRefs();
    const roomLookup = await _ensureCanonicalRoomDataForJoin(
        socket,
        clientId,
        roomId,
        joinOptions,
        roomDirectoryManager,
        roomRefreshOperationLease,
        commandIntent, realtimeSession
    );
    if (!_assertVoiceJoinAuthority(
        roomDirectoryManager,
        commandIntent,
        roomRefreshOperationLease,
        'room-directory readiness', realtimeSession
    )) return realtimeSession.commandResult(commandIntent, 'cancelled', 'superseded');
    if (roomLookup.disposition !== 'applied') return realtimeSession.commandResult(commandIntent, roomLookup.disposition, roomLookup.reason);
    const roomData = roomLookup.value;
    const roomType = joinOptions.hiddenRoom === true
        ? String(joinOptions.roomType || '').trim().toLowerCase()
        : _resolveRoomType(roomId, roomData);

    if (joinOptions.hiddenRoom === true && !roomType) {
        throw new Error(`[VoiceRoomCommands] Hidden room ${roomId} requires explicit canonical roomType`);
    }
    const mediaRoomId = _resolveMediaRoomIdForJoin(roomId, joinOptions);

    const isTextRoom = roomType === 'text';
    const isForumRoom = roomType === 'forum';

    if (!isTextRoom && !isForumRoom) {
        if (joinOptions.waitForE2eeDeviceIdentityReady) {
            const controller = new AbortController();
            const readinessOwner = commandIntent.owner.scope.child('identity-readiness', { stop: () => controller.abort() });
            let readiness;
            try {
                readiness = await readinessOwner.scope.wait('identity-ready', () => joinOptions.waitForE2eeDeviceIdentityReady({
                    signal: controller.signal,
                    allowPendingLink: true,
                    onPending: joinOptions.onIdentityPending
                }).then(ready => ({ disposition: ready ? 'ready' : 'not-ready' }), error => {
                    if (commandIntent.owner.scope.isCancellation(error)) throw error;
                    if (error.code !== 'E2EE_DEVICE_IDENTITY_NOT_READY' && error.code !== 'E2EE_SCOPE_HELD_ELSEWHERE') throw error;
                    return { disposition: 'not-ready' };
                }));
            } finally {
                await readinessOwner.retire('identity-wait-complete');
            }
            if (!realtimeSession.assertVoiceCommandIntent(commandIntent, 'identity-readiness')) return realtimeSession.commandResult(commandIntent, 'cancelled', 'superseded');
            if (readiness.disposition === 'not-ready') return realtimeSession.commandResult(commandIntent, 'not-ready', 'identity-not-ready');
        }
        const {
            micProcessingOptions,
            screenShareWatcherRosterEnabled,
            screenShareWatcherNotificationsEnabled,
            autoExpandSingleWatchedShareEnabled
        } = await commandIntent.owner.scope.run('voice-preflight-preferences', scope => _loadJoinRoomPreferences(scope, roomRuntimeContext));
        if (!_assertVoiceJoinAuthority(
            roomDirectoryManager,
            commandIntent,
            roomRefreshOperationLease,
            'voice preferences readiness', realtimeSession
        )) return realtimeSession.commandResult(commandIntent, 'cancelled', 'superseded');
        const displayName = _resolveJoinRoomDisplayName(domRefs);
        const audioInputDeviceId = domRefs.audioInput ? domRefs.audioInput.value : null;

        if (!_assertVoiceJoinAuthority(
            roomDirectoryManager,
            commandIntent,
            roomRefreshOperationLease,
            'voice transition commit', realtimeSession
        )) return realtimeSession.commandResult(commandIntent, 'cancelled', 'superseded');
        const result = await realtimeSession.switchVoiceRoom({
            roomId,
            mediaRoomId,
            roomName,
            roomType,
            clientId,
            socket,
            hiddenRoom: joinOptions.hiddenRoom === true,
            displayName,
            audioInputDeviceId,
            micProcessingOptions,
            skipInitialMedia: joinOptions.skipInitialMedia === true,
            screenShareWatcherRosterEnabled,
            screenShareWatcherNotificationsEnabled,
            autoExpandSingleWatchedShareEnabled
        }, commandIntent);
        if (result.disposition === 'applied') roomRuntimeContext.getMuteManager().refreshUI();
        return result;
    }

    const chatUI = roomRuntimeContext.getChatUI();
    if (isTextRoom) {
        requireRuntimeManager(chatUI, 'ChatUI', 'updateTextRoomsList');
        requireRuntimeManager(chatUI, 'ChatUI', 'joinTextRoom');
        const currentRoomInfo = {
            roomId,
            name: roomName,
            roomType,
            peers: []
        };
        chatUI.updateTextRoomsList([currentRoomInfo]);
        await chatUI.joinTextRoom({ roomId, roomName });
        if (isTextRoom) {
            domRefs.chatTabButton?.click();
        }
    }

    if (isTextRoom) {
        await refreshRooms(socket, clientId);
    }

    if (!isTextRoom) {
        requireRuntimeManager(roomRuntimeContext.getMuteManager(), 'MuteManager', 'refreshUI').refreshUI();
    }
    return realtimeSession.commandResult(commandIntent, 'applied', 'non-voice-room-joined');
}

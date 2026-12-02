import { createRoomClassificationPinStore } from '../../room/roomClassificationPinStore.js';
import { readServerWireCompatibility } from '../../server/serverWireCompatibility.js';
import { createE2eeScopeCustody } from '../../e2ee/deviceIdentity/scopeCustody.js';
import { SocketIngressDispatcher } from '../services/createSocketIngressDispatcher.js';
import { DeviceIdentityManager } from '../../e2ee/DeviceIdentityManager.js';
import { E2eeMlsWorkerPool } from '../../e2ee/E2eeMlsWorkerPool.js';
import { DeviceLinkingManager } from '../../e2ee/DeviceLinkingManager.js';
import { HistoryTransferPanel } from '../../e2ee/HistoryTransferPanel.js';
import { HistoryTransferManager } from '../../e2ee/HistoryTransferManager.js';
import { RecoveryBackupManager } from '../../e2ee/RecoveryBackupManager.js';
import { RecoverySecurityPanel } from '../../e2ee/RecoverySecurityPanel.js';
import { createRecoveryBackupContentsProvider } from '../../e2ee/recoveryBackupContents.js';
import { MLSGroupManager } from '../../e2ee/MLSGroupManager.js';
import { roomActorConnection } from '../../e2ee/mlsGroup/roomActor.js';
import { ConversationCryptoManager } from '../../e2ee/ConversationCryptoManager.js';
import { MediaEncryptionManager } from '../../e2ee/MediaEncryptionManager.js';
import {
    createMediaTransformController,
    createBrowserTransformWorker,
    createBrowserMessageChannel,
    resolveRtcRtpScriptTransformClass
} from '../../e2ee/mediaEncryption/createMediaTransformController.js';
import { isCapabilityGated } from '../shared/clientCapabilityGates.js';
import { createLifecycleCleanupTransaction } from './createLifecycleCleanupTransaction.js';
import { DeviceManager } from '../../mediasoup/core/DeviceManager.js';
import { normalizeVoiceResponse } from '../../mediasoup/voiceOwnerResults.js';
import {
    socketGateway as runtimeSocketGatewayService,
    socketMessages as runtimeSocketMessagesService
} from '../runtime/socketRuntime.js';
import { createProfileServerUrl, createProfileAuthScope } from '../shared/sessionProfileContract.js';
import { refreshRooms, joinVoiceRoom, initializeRealtimeSessionOwner } from '../../mediasoup/voiceRoomCommands.js';
import {
    attachRoomRuntimeContext,
    detachRoomRuntimeContext,
    getSelectedAudioOutputDeviceId,
    getSelectedAudioOutputState,
    setSelectedAudioOutputDeviceId
} from '../../mediasoup/roomRuntimeState.js';
import {
    attachMultiRoomManager,
    attachRemoteStreamElementFactory,
    attachScreenWatchManager,
    attachScreenWatchRenderer,
    attachServerMediaStatsOwner,
    detachActiveVoiceSession,
    detachMultiRoomManager,
    detachRealtimeSession,
    detachRemoteStreamElementFactory,
    detachScreenWatchManager,
    detachScreenWatchRenderer,
    detachServerMediaStatsOwner,
    getMultiRoomManager as getMediaMultiRoomManager,
    getScreenWatchManager,
    getScreenWatchRenderer,
    getServerMediaStatsOwner
} from '../../mediasoup/mediaRuntimeManagers.js';
import {
    CLIENT_V2_USER_VOLUME_MANAGER_SOURCE,
    createShellOwner,
    createMediaEngineOwner,
    createCaptureOwner,
    createDiagnosticsOwner,
    createWebSocketReadyStates,
    hasElectronCaptureBridge,
    resolvePreferredAuthDisplayName
} from './runtimeDependencyOwners.js';

const E2EE_DEVICE_IDENTITY_READY_EVENT = 'e2ee-device-identity-ready';
const E2EE_DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT = 'e2ee-device-identity-replacement-begun';
const E2EE_DEVICE_IDENTITY_FAILED_EVENT = 'e2ee-device-identity-failed';
const E2EE_DEVICE_IDENTITY_SCOPE_CUSTODY_LOST_EVENT = 'e2ee-device-identity-scope-custody-lost';

const ACCOUNT_DELETION_TASK_EXPECTED_ERROR_CODES = new Set([
    'E2EE_ROOM_MLS_PUBLICATION_STALE',
    'CLIENT_V2_SOCKET_CONNECTION_STALE',
    'CLIENT_V2_SOCKET_INGRESS_FATAL',
    'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE'
]);

const REQUIRED_RUNTIME_MANAGER_CONSTRUCTION_DEPS = Object.freeze([
    'getLogger',
    'getLocalStateSetAsideNotice',
    'getSessionRuntimeOwner',
    'getUserVolumeManager',
    'getElementById',
    'querySelector',
    'getRuntimeLocation',
    'getBrowserRuntime',
    'getNavigatorInfo',
    'getViewportSize',
    'createCustomEvent',
    'dispatchGlobalEvent',
    'addGlobalEventListener',
    'removeGlobalEventListener',
    'getLocalStorageItem',
    'setLocalStorageItem',
    'removeLocalStorageItem',
    'getElectronBridge',
    'getAppLogger',
    'getChatUI',
    'getServerListStore',
    'getCaptureRuntimeState',
    'getAuthSessionState',
    'getScreenSharePolicyState',
    'getCapabilityGateState',
    'getScreenWatchPreferencesState',
    'getLogOutputConfigState',
    'getRoomDirectoryState',
    'getNotificationDeliveryService',
    'getManager',
    'getConnectionSocket',
    'getConnectionSocketEngine',
    'getConnectionAuthOperations',
    'getSessionSocketConnectionOperations',
    'getSettingsPanelManager',
    'setClientId',
    'getClientId',
    'setScreenShareReceivePreference',
    'persistStreamQualityPreferencePatch',
    'getLoginCommand',
    'getRestorePersistedSessionCommand',
    'getVerifyTwoFactorCommand',
    'getSendTwoFactorOtpCommand',
    'getEnrollTwoFactorCommand',
    'getConfirmTwoFactorEnrollmentCommand',
    'getDisableTwoFactorCommand',
    'getEnsureVerifiedSessionCommand',
    'getRegisterAccountCommand',
    'getCompleteDesktopSocialSessionCommand',
    'getLogoutCommand',
    'getSelectServerProfileCommand',
    'getVoiceStateSelector',
    'getJoinVoiceRoomCommand',
    'getLeaveVoiceRoomCommand',
    'getJoinTextRoom',
    'getOutboxExecutionReadiness',
    'getAcceptConversationCallCommand',
    'getDeclineConversationCallCommand',
    'getLeaveConversationCallCommand',
    'getApplyConversationCallTransition',
    'queueTextRoomMlsEnrollment',
    'resetTextRoomMlsEnrollmentAfterAccessLoss',
    'requeueTextRoomMlsEnrollmentAfterIdentityReady',
    'getTextRoomMlsRoomResetOwner',
    'parkTextRoomMlsEnrollmentForIdentityReplacement',
    'parkTextRoomMlsEnrollmentForScopeCustodyLoss',
]);

function validateRuntimeManagerConstructionDeps(deps) {
    if (!deps || typeof deps !== 'object') {
        throw new Error('[RuntimeManagerConstruction] dependency object is required');
    }
    if (!(deps.managers instanceof Map)) {
        throw new Error('[RuntimeManagerConstruction] managers must be the canonical Map');
    }
    for (const name of REQUIRED_RUNTIME_MANAGER_CONSTRUCTION_DEPS) {
        if (typeof deps[name] !== 'function') {
            throw new Error(`[RuntimeManagerConstruction] required dependency ${name} must be a function`);
        }
    }
    return deps;
}

function createConstructionSlot(label) {
    let initialized = false;
    let value;
    return {
        bind(owner) {
            if (initialized) {
                throw new Error(`[ClientV2RuntimeManagers] ${label} is already initialized`);
            }
            value = owner;
            initialized = true;
            return owner;
        },
        getIfConstructed() {
            return initialized ? value : null;
        },
        get() {
            if (!initialized) {
                throw new Error(`[ClientV2RuntimeManagers] ${label} is not initialized`);
            }
            return value;
        }
    };
}

export class RuntimeManagerConstruction {
    _getE2eeScopeCustody() {
        if (this._scopeCustody === null) {
            const runtime = this._getBrowserRuntime();
            this._scopeCustody = createE2eeScopeCustody({
                indexedDB: runtime.getIndexedDB(), locks: runtime.getLockManager(),
                getLocalStorageItem: key => runtime.getLocalStorageItem(key),
                removeLocalStorageItem: key => runtime.removeLocalStorageItem(key),
                electronBridge: this._getElectronBridge(), randomUUID: () => crypto.randomUUID(), now: () => new Date().toISOString()
            });
        }
        return this._scopeCustody;
    }

    _getRoomClassificationPinStore() {
        this._roomClassificationPinStore ??= createRoomClassificationPinStore({
            indexedDB: this._getBrowserRuntime().getIndexedDB(), now: () => new Date().toISOString()
        });
        return this._roomClassificationPinStore;
    }

    constructor(deps) {
        this._deps = validateRuntimeManagerConstructionDeps(deps);
        this._scopeCustody = null;
        this._roomClassificationPinStore = null;
        this.managers = deps.managers;
        Object.defineProperty(this, 'logger', { get: deps.getLogger });
        this._getLocalStateSetAsideNotice = deps.getLocalStateSetAsideNotice;
        this._getSessionRuntimeOwner = deps.getSessionRuntimeOwner;
        this._getUserVolumeManager = deps.getUserVolumeManager;
        this._getElementById = deps.getElementById;
        this._querySelector = deps.querySelector;
        this._getRuntimeLocation = deps.getRuntimeLocation;
        this._getBrowserRuntime = deps.getBrowserRuntime;
        this._getNavigatorInfo = deps.getNavigatorInfo;
        this._getViewportSize = deps.getViewportSize;
        this._createCustomEvent = deps.createCustomEvent;
        this._dispatchGlobalEvent = deps.dispatchGlobalEvent;
        this._addGlobalEventListener = deps.addGlobalEventListener;
        this._removeGlobalEventListener = deps.removeGlobalEventListener;
        this._getLocalStorageItem = deps.getLocalStorageItem;
        this._setLocalStorageItem = deps.setLocalStorageItem;
        this._removeLocalStorageItem = deps.removeLocalStorageItem;
        this._getElectronBridge = deps.getElectronBridge;
        this._getAppLogger = deps.getAppLogger;
        this._getChatUI = deps.getChatUI;
        this._getServerListStore = deps.getServerListStore;
        this._getCaptureRuntimeState = deps.getCaptureRuntimeState;
        this._getAuthSessionState = deps.getAuthSessionState;
        this._getScreenSharePolicyState = deps.getScreenSharePolicyState;
        this._getCapabilityGateState = deps.getCapabilityGateState;
        this._getScreenWatchPreferencesState = deps.getScreenWatchPreferencesState;
        this._getLogOutputConfigState = deps.getLogOutputConfigState;
        this._getRoomDirectoryState = deps.getRoomDirectoryState;
        this._getClientV2NotificationDeliveryService = deps.getNotificationDeliveryService;
        this._getManager = deps.getManager;
        this.getConnectionSocket = deps.getConnectionSocket;
        this._getConnectionSocketEngine = deps.getConnectionSocketEngine;
        this.getConnectionAuthOperations = deps.getConnectionAuthOperations;
        this.getSessionSocketConnectionOperations = deps.getSessionSocketConnectionOperations;
        this.getSettingsPanelManager = deps.getSettingsPanelManager;
        this._setClientId = deps.setClientId;
        this._getClientId = deps.getClientId;
        this.setScreenShareReceivePreference = deps.setScreenShareReceivePreference;
        this.persistStreamQualityPreferencePatch = deps.persistStreamQualityPreferencePatch;
        this._getLoginCommand = deps.getLoginCommand;
        this._getRestorePersistedSessionCommand = deps.getRestorePersistedSessionCommand;
        this._getVerifyTwoFactorCommand = deps.getVerifyTwoFactorCommand;
        this._getSendTwoFactorOtpCommand = deps.getSendTwoFactorOtpCommand;
        this._getEnrollTwoFactorCommand = deps.getEnrollTwoFactorCommand;
        this._getConfirmTwoFactorEnrollmentCommand = deps.getConfirmTwoFactorEnrollmentCommand;
        this._getDisableTwoFactorCommand = deps.getDisableTwoFactorCommand;
        this._getEnsureVerifiedSessionCommand = deps.getEnsureVerifiedSessionCommand;
        this._getRegisterAccountCommand = deps.getRegisterAccountCommand;
        this._getCompleteDesktopSocialSessionCommand = deps.getCompleteDesktopSocialSessionCommand;
        this._getLogoutCommand = deps.getLogoutCommand;
        this._getSelectServerProfileCommand = deps.getSelectServerProfileCommand;
        this._getClientV2VoiceStateSelector = deps.getVoiceStateSelector;
        this._getClientV2JoinVoiceRoomCommand = deps.getJoinVoiceRoomCommand;
        this._getClientV2LeaveVoiceRoomCommand = deps.getLeaveVoiceRoomCommand;
        this._getClientV2JoinTextRoom = deps.getJoinTextRoom;
        this._getOutboxExecutionReadiness = deps.getOutboxExecutionReadiness;
        this._getClientV2AcceptConversationCallCommand = deps.getAcceptConversationCallCommand;
        this._getClientV2DeclineConversationCallCommand = deps.getDeclineConversationCallCommand;
        this._getClientV2LeaveConversationCallCommand = deps.getLeaveConversationCallCommand;
        this.queueTextRoomMlsEnrollment = deps.queueTextRoomMlsEnrollment;
        this.resetTextRoomMlsEnrollmentAfterAccessLoss = deps.resetTextRoomMlsEnrollmentAfterAccessLoss;
        this._requeueTextRoomMlsEnrollmentAfterIdentityReady = deps.requeueTextRoomMlsEnrollmentAfterIdentityReady;
        this._getTextRoomMlsRoomResetOwner = deps.getTextRoomMlsRoomResetOwner;
        this._parkTextRoomMlsEnrollmentForIdentityReplacement = deps.parkTextRoomMlsEnrollmentForIdentityReplacement;
        this._parkTextRoomMlsEnrollmentForScopeCustodyLoss = deps.parkTextRoomMlsEnrollmentForScopeCustodyLoss;
        this._getRuntimeProperty = (name) => deps.getBrowserRuntime().getRuntimeProperty(name);
        this._setRuntimeProperty = (name, value) => deps.getBrowserRuntime().setRuntimeProperty(name, value);
        this._getWorkerClass = () => deps.getBrowserRuntime().getWorkerClass();
        this._getMediaStreamTrackProcessorClass = () => deps.getBrowserRuntime().getMediaStreamTrackProcessorClass();
        this._getHTMLCanvasElementClass = () => deps.getBrowserRuntime().getHTMLCanvasElementClass();
        this._getOffscreenCanvasClass = () => deps.getBrowserRuntime().getOffscreenCanvasClass();
        this._voiceJoinPathPrewarmCompletedSocket = null;
        this._voiceJoinPathPrewarmPromise = null;
        this._voiceJoinPathPrewarmSocket = null;
        this._makeDraggableAndResizable = null;
        this._teardownDraggableAndResizable = null;
        this._createRemoteStreamElement = null;
        this._multiRoomManager = null;
        this._screenWatchRenderer = null;
        this._screenWatchManager = null;
        this._serverMediaStatsOwner = null;
        this._roomRuntimeContext = null;
        this._activeVoiceSessionChangedHandler = null;
        this._watchedProducerPausedStateChangedHandler = null;
        this._e2eeIdentityReadyHandler = null;
        this._e2eeIdentityReplacementBegunHandler = null;
        this._e2eeIdentityFailedHandler = null;
        this._e2eeScopeCustodyLostHandler = null;
        this._accountAccessMode = 'denied';
        this._pendingAccountDeletionTasks = new Map();
        this._accountDeletionTaskDrainPromise = null;
        this._unsubscribeRoomAuthorityIngress = null;
        this._unsubscribeConnectionReadiness = null;
        this._roomDirectoryManager = null;
        this._roomsLoadedHandler = null;
        this._constructionGeneration = 0;
        this._cleanupTransaction = null;
        this._destroyInFlight = null;
        this._externallyOwnedManagerNames = new Set();
        this._managerDisposers = new Map();
        this._unpublishedManagerDisposers = new Map();
    }

    getRealtimeSession() {
        if (!this._constructionLifetime) return null;
        return this._constructionLifetime.getRealtimeSession();
    }

    _beginConstructionLifecycle() {
        if (this._cleanupTransaction?.hasIncompleteStages()) {
            throw new Error('[ClientV2RuntimeManagers] Cannot initialize while runtime construction cleanup remains incomplete');
        }
        this._externallyOwnedManagerNames.clear();
        this._constructionGeneration += 1;
        this._accountAccessMode = 'denied';
        const lifecycleGeneration = this._constructionGeneration;
        const realtime = createConstructionSlot('realtime session');
        const lifetime = {
            realtime,
            multiRoom: createConstructionSlot('multi-room manager'),
            renderer: createConstructionSlot('screen watch renderer'),
            watch: createConstructionSlot('screen watch manager'),
            stats: createConstructionSlot('server media stats owner'),
            encryption: createConstructionSlot('media encryption manager'),
            hasRealtime: false,
            bindRealtimeSession(session) {
                realtime.bind(session);
                lifetime.hasRealtime = true;
            },
            getRealtimeSession() {
                return lifetime.hasRealtime ? realtime.get() : null;
            }
        };
        this._constructionLifetime = lifetime;
        const cleanup = createLifecycleCleanupTransaction({
            label: `Client V2 runtime construction generation ${lifecycleGeneration}`
        });

        cleanup.register('unpublished managers', async () => {
            const failures = [];
            for (const [name, ownership] of this._unpublishedManagerDisposers) {
                try {
                    await ownership.dispose();
                    this._unpublishedManagerDisposers.delete(name);
                } catch (error) {
                    failures.push(error);
                }
            }
            if (failures.length > 0) {
                throw new AggregateError(failures, '[ClientV2RuntimeManagers] Unpublished manager cleanup failed');
            }
        });

        cleanup.register('registry context and factories', () => {
            detachRoomRuntimeContext(this._roomRuntimeContext);
            detachRemoteStreamElementFactory(this._createRemoteStreamElement);
            this._roomRuntimeContext = null;
            this._createRemoteStreamElement = null;
            this._makeDraggableAndResizable = null;
            this._teardownDraggableAndResizable = null;
        });
        cleanup.register('screen watch renderer', () => {
            if (this._screenWatchRenderer) {
                this._screenWatchRenderer.cleanupAll();
                detachScreenWatchRenderer(this._screenWatchRenderer);
                this._screenWatchRenderer = null;
            }
        });
        cleanup.register('multi-room manager', async () => {
            if (this._multiRoomManager) {
                await this._multiRoomManager.destroy();
                detachMultiRoomManager(this._multiRoomManager);
                this._multiRoomManager = null;
            }
        });
        cleanup.register('server media stats owner', () => {
            if (this._serverMediaStatsOwner) {
                this._serverMediaStatsOwner.destroy();
                detachServerMediaStatsOwner(this._serverMediaStatsOwner);
                this._serverMediaStatsOwner = null;
            }
        });
        cleanup.register('screen watch manager', async () => {
            if (this._screenWatchManager) {
                await this._screenWatchManager.stopAllWatchingScreenShares();
                detachScreenWatchManager(this._screenWatchManager);
                this._screenWatchManager = null;
            }
        });
        cleanup.register('realtime session', async () => {
            const realtimeSession = lifetime.getRealtimeSession();
            const activeVoiceSession = realtimeSession?.getActiveVoiceSession() || null;
            if (realtimeSession) {
                await realtimeSession.clearActiveVoiceSession({
                    reason: 'runtime-destroy'
                });
                detachRealtimeSession(realtimeSession);
            }
            detachActiveVoiceSession(activeVoiceSession);
        });
        cleanup.register('construction subscriptions', () => {
            this._constructionGeneration += 1;
            if (this._e2eeIdentityReadyHandler) {
                this._removeGlobalEventListener(
                    E2EE_DEVICE_IDENTITY_READY_EVENT,
                    this._e2eeIdentityReadyHandler
                );
                this._e2eeIdentityReadyHandler = null;
            }
            if (this._e2eeIdentityReplacementBegunHandler) {
                this._removeGlobalEventListener(
                    E2EE_DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT,
                    this._e2eeIdentityReplacementBegunHandler
                );
                this._e2eeIdentityReplacementBegunHandler = null;
            }
            if (this._e2eeIdentityFailedHandler) {
                this._removeGlobalEventListener(
                    E2EE_DEVICE_IDENTITY_FAILED_EVENT,
                    this._e2eeIdentityFailedHandler
                );
                this._e2eeIdentityFailedHandler = null;
            }
            if (this._e2eeScopeCustodyLostHandler) {
                this._removeGlobalEventListener(
                    E2EE_DEVICE_IDENTITY_SCOPE_CUSTODY_LOST_EVENT,
                    this._e2eeScopeCustodyLostHandler
                );
                this._e2eeScopeCustodyLostHandler = null;
            }
            if (this._unsubscribeRoomAuthorityIngress) {
                this._unsubscribeRoomAuthorityIngress();
                this._unsubscribeRoomAuthorityIngress = null;
            }
            if (this._unsubscribeConnectionReadiness) {
                this._unsubscribeConnectionReadiness();
                this._unsubscribeConnectionReadiness = null;
            }
            if (this._activeVoiceSessionChangedHandler) {
                this._removeGlobalEventListener(
                    'active-voice-session-changed',
                    this._activeVoiceSessionChangedHandler
                );
                this._activeVoiceSessionChangedHandler = null;
            }
            if (this._multiRoomManager && this._watchedProducerPausedStateChangedHandler) {
                this._multiRoomManager.off(
                    'watchedProducerPausedStateChanged',
                    this._watchedProducerPausedStateChangedHandler
                );
                this._watchedProducerPausedStateChangedHandler = null;
            }
            if (this._roomDirectoryManager && this._roomsLoadedHandler) {
                this._roomDirectoryManager.off('roomsLoaded', this._roomsLoadedHandler);
                this._roomDirectoryManager = null;
                this._roomsLoadedHandler = null;
            }
            this._voiceJoinPathPrewarmCompletedSocket = null;
            this._voiceJoinPathPrewarmSocket = null;
            this._voiceJoinPathPrewarmPromise = null;
        });
        this._cleanupTransaction = cleanup;
    }

    async destroy() {
        if (this._destroyInFlight) {
            return await this._destroyInFlight;
        }
        const cleanupTransaction = this._cleanupTransaction;
        if (!cleanupTransaction) {
            return;
        }
        this._destroyInFlight = (async () => {
            await cleanupTransaction.teardown();
            if (
                this._cleanupTransaction === cleanupTransaction &&
                !cleanupTransaction.hasIncompleteStages()
            ) {
                this._cleanupTransaction = null;
            }
        })();
        try {
            return await this._destroyInFlight;
        } finally {
            this._destroyInFlight = null;
        }
    }

    isExternallyOwnedManager(name) {
        return this._externallyOwnedManagerNames.has(name);
    }

    beginManagerDestroy(name, instance) {
        const ownership = this._managerDisposers.get(name);
        if (!ownership || ownership.instance !== instance) {
            throw new Error(`[ClientV2RuntimeManagers] ${name} is missing its explicit teardown contract`);
        }
        if (ownership.completion) return ownership.completion;
        let dispose;
        try { dispose = ownership.dispose(); } catch (error) { dispose = Promise.reject(error); }
        ownership.completion = Promise.resolve(dispose).then(
            (value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason })
        );
        return ownership.completion;
    }

    async destroyManager(name, instance) {
        const result = await this.beginManagerDestroy(name, instance);
        if (result.status === 'rejected') {
            this._managerDisposers.get(name).completion = null;
            throw result.reason;
        }
        this._managerDisposers.delete(name);
    }

    async initializeManagers() {
        this._beginConstructionLifecycle();
        const sessionRuntimeOwner = this._getSessionRuntimeOwner();
        const shellOwner = createShellOwner();
        const mediaEngineOwner = createMediaEngineOwner();
        const captureOwner = createCaptureOwner();
        const diagnosticsOwner = createDiagnosticsOwner();
        const {
            AuthSessionPresentationOwner,
            SocialProviderLoginOwner,
            AuthProfileOwner,
            TwoFactorUiOwner,
            ConnectionSocketEngine
        } = sessionRuntimeOwner;
        const {
            ServerSidebarManager,
            SettingsPanelManager,
            TabManager,
            ThemeManager,
            PreferencesManager,
            AppUpdateController,
            DragDropManager,
            ContextMenuManager,
            ScreenSharePopoutMenuController,
            AuthenticatedAssetPath
        } = shellOwner;
        const {
            RemoteStreamManager,
            isExpectedPreconditionError,
            MuteManager,
            PushToTalkManager,
            AudioDeviceManager,
            LoopbackManager,
            UserVolumeManager,
            MicProcessingConfig,
            MicProcessingPipeline,
            SharedMicManager,
            ScreenShareWatcherUXManager,
            MultiRoomManager,
            ServerMediaStatsOwner,
            WorkerRenderManager,
            ScreenWatchRenderer,
            ScreenWatchManager,
            WebcamControlManager,
            CallManager
        } = mediaEngineOwner;
        const {
            ScreenShareModal,
            CaptureSourceManager,
            CaptureControlManager,
            CaptureProviderLifecycleOwner,
            ScreenShareEncodingConfig: screenShareEncodingConfigModule
        } = captureOwner;
        const {
            LogConfigManager,
            TelemetryCollector,
            PeerUIManager,
            RoomUIManager,
            RenderedRoomOwner
        } = diagnosticsOwner;

        if (typeof SocketIngressDispatcher !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] SocketIngressDispatcher module did not export SocketIngressDispatcher');
        }
        if (typeof DeviceIdentityManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DeviceIdentityManager module did not export DeviceIdentityManager');
        }
        if (typeof DeviceLinkingManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DeviceLinkingManager module did not export DeviceLinkingManager');
        }
        if (typeof HistoryTransferPanel !== 'function') throw new Error('[ClientV2RuntimeManagers] HistoryTransferPanel module did not export HistoryTransferPanel');
        if (typeof HistoryTransferManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] HistoryTransferManager module did not export HistoryTransferManager');
        }
        if (typeof RecoveryBackupManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] RecoveryBackupManager module did not export RecoveryBackupManager');
        }
        if (typeof RecoverySecurityPanel !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] RecoverySecurityPanel module did not export RecoverySecurityPanel');
        }
        if (typeof MLSGroupManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MLSGroupManager module did not export MLSGroupManager');
        }
        if (typeof ConversationCryptoManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ConversationCryptoManager module did not export ConversationCryptoManager');
        }
        if (typeof MediaEncryptionManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MediaEncryptionManager module did not export MediaEncryptionManager');
        }
        if (typeof createMediaTransformController !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] media transform controller module did not export createMediaTransformController');
        }
        if (typeof ServerSidebarManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ServerSidebarManager module did not export ServerSidebarManager');
        }
        if (typeof SettingsPanelManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] SettingsPanelManager module did not export SettingsPanelManager');
        }
        if (typeof TabManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] TabManager module did not export TabManager');
        }
        if (typeof ThemeManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ThemeManager module did not export ThemeManager');
        }
        if (typeof PreferencesManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] PreferencesManager module did not export PreferencesManager');
        }
        if (typeof AppUpdateController !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] AppUpdateController module did not export AppUpdateController');
        }
        if (typeof LogConfigManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] LogConfigManager module did not export LogConfigManager');
        }
        if (typeof RemoteStreamManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] RemoteStreamManager module did not export RemoteStreamManager');
        }
        if (typeof ScreenShareModal !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ScreenShareModal module did not export ScreenShareModal');
        }
        if (typeof MuteManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MuteManager module did not export MuteManager');
        }
        if (typeof PushToTalkManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] PushToTalkManager module did not export PushToTalkManager');
        }
        if (typeof AudioDeviceManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] AudioDeviceManager module did not export AudioDeviceManager');
        }
        if (typeof LoopbackManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] LoopbackManager module did not export LoopbackManager');
        }
        if (typeof CaptureSourceManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] CaptureSourceManager module did not export CaptureSourceManager');
        }
        if (typeof CaptureControlManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] CaptureControlManager module did not export CaptureControlManager');
        }
        if (typeof CaptureProviderLifecycleOwner !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] CaptureProviderLifecycleOwner module did not export CaptureProviderLifecycleOwner');
        }
        if (typeof CallManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] CallManager module did not export CallManager');
        }
        if (typeof TelemetryCollector !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] TelemetryCollector module did not export TelemetryCollector');
        }
        if (typeof UserVolumeManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] UserVolumeManager module did not export UserVolumeManager');
        }
        if (typeof DragDropManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DragDropManager module did not export DragDropManager');
        }
        if (typeof ContextMenuManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ContextMenuManager module did not export ContextMenuManager');
        }
        if (typeof ScreenSharePopoutMenuController !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ScreenSharePopoutMenuController module did not export ScreenSharePopoutMenuController');
        }
        if (!MicProcessingConfig || typeof MicProcessingConfig.normalizeMicProcessingConfig !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MicProcessingConfig module did not export MicProcessingConfig');
        }
        if (typeof MicProcessingPipeline !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MicProcessingPipeline module did not export MicProcessingPipeline');
        }
        if (typeof SharedMicManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] SharedMicManager module did not export SharedMicManager');
        }
        if (typeof ScreenShareWatcherUXManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ScreenShareWatcherUXManager module did not export ScreenShareWatcherUXManager');
        }
        if (typeof MultiRoomManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MultiRoomManager module did not export MultiRoomManager');
        }
        if (typeof ServerMediaStatsOwner !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ServerMediaStatsOwner module did not export ServerMediaStatsOwner');
        }
        if (typeof PeerUIManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] PeerUIManager module did not export PeerUIManager');
        }
        if (typeof RoomUIManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] RoomUIManager module did not export RoomUIManager');
        }
        if (typeof RenderedRoomOwner !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] RenderedRoomOwner module did not export RenderedRoomOwner');
        }
        if (typeof WebcamControlManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] WebcamControlManager module did not export WebcamControlManager');
        }
        if (typeof WorkerRenderManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] WorkerRenderManager module did not export WorkerRenderManager');
        }
        if (typeof ScreenWatchRenderer !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ScreenWatchRenderer module did not export ScreenWatchRenderer');
        }
        if (typeof ScreenWatchManager !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] ScreenWatchManager module did not export ScreenWatchManager');
        }
        const socketRuntime = {
            socketMessages: runtimeSocketMessagesService,
            socketGateway: runtimeSocketGatewayService
        };
        const authenticatedAssetPathModule = { AuthenticatedAssetPath };
        const socketMessages = socketRuntime.socketMessages || null;
        const socketGateway = socketRuntime.socketGateway || null;
        const lifetime = this._constructionLifetime;
        const getActiveVoiceSession = () => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null;
        if (
            !socketMessages
            || typeof socketMessages.sendSocketMessage !== 'function'
            || typeof socketMessages.resolveSocketCallback !== 'function'
            || typeof socketMessages.getSocketCallbackDebugKeys !== 'function'
            || typeof socketMessages.retireSocketRequests !== 'function'
        ) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 socketMessages service is required');
        }
        if (!socketGateway || typeof socketGateway.getState !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 socketGateway service is required');
        }
        const refreshRoomsForAccountAccess = async (socket, clientId, options) => {
            if (this._accountAccessMode === 'account_deletion_cleanup') {
                return { data: [] };
            }
            return await refreshRooms(socket, clientId, options);
        };
        const executeAccountDeletionTasks = async () => {
            if (this._accountDeletionTaskDrainPromise) {
                return await this._accountDeletionTaskDrainPromise;
            }
            const identityManager = this._getManager('deviceIdentityManager');
            if (identityManager?.getDiagnostics?.().status !== 'ready') {
                return false;
            }
            const actionOrder = new Map([
                ['owner_transfer', 0],
                ['member_remove', 1],
                ['external_join_handoff', 2],
                ['signed_room_purge', 3]
            ]);
            const promise = (async () => {
                const currentUserId = String(this._getAuthSessionState().getCurrentUserId() || '');
                const manager = this._getManager('mlsGroupManager');
                const tasks = [...this._pendingAccountDeletionTasks.values()].sort((left, right) => {
                    const actionComparison = (actionOrder.get(left.action) ?? 99) - (actionOrder.get(right.action) ?? 99);
                    if (actionComparison !== 0) {
                        return actionComparison;
                    }
                    const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
                    return createdAtComparison !== 0
                        ? createdAtComparison
                        : left.taskId.localeCompare(right.taskId);
                });
                for (const task of tasks) {
                    if (task.assignedUserId !== currentUserId) {
                        continue;
                    }
                    if (!manager) {
                        throw new Error('[ClientV2RuntimeManagers] MLSGroupManager is required for account deletion tasks');
                    }
                    try {
                        if (task.action === 'owner_transfer') {
                            const result = await manager.transferPrivateRoomOwnership({
                                roomId: task.roomId,
                                successorUserId: task.details.successorUserId
                            });
                            if (result.outcome === 'refused') continue;
                        } else if (task.action === 'member_remove') {
                            if (task.details.removalKind === 'private_member') {
                                const result = await manager.removeRoomConversationMember({
                                    roomId: task.roomId,
                                    targetUserId: task.details.targetUserId
                                });
                                if (result.outcome === 'refused') continue;
                            } else {
                                manager.requestAccountDeletionRoomLeafRemoval({
                                    roomId: task.roomId,
                                    targetUserId: task.details.targetUserId
                                });
                            }
                        } else if (task.action === 'external_join_handoff') {
                            const result = await manager.republishRoomConversationExternalJoinInfo({ roomId: task.roomId });
                            if (result.outcome === 'refused') continue;
                        } else if (task.action === 'signed_room_purge') {
                            const prepared = await socketGateway.request('preparePrivateRoomPurge', {
                                roomId: task.roomId
                            }, {
                                owner: 'client-v2-account-deletion-task-owner'
                            });
                            const proof = await manager.signPrivateRoomPurgeConfirmation({
                                roomId: task.roomId,
                                purgeOperationId: prepared.data.purgeOperationId,
                                confirmationPayload: prepared.data.confirmationPayload
                            });
                            await socketGateway.request('confirmPrivateRoomPurge', {
                                roomId: task.roomId,
                                purgeOperationId: prepared.data.purgeOperationId,
                                proof
                            }, {
                                owner: 'client-v2-account-deletion-task-owner'
                            });
                        }
                    } catch (error) {
                        if (!ACCOUNT_DELETION_TASK_EXPECTED_ERROR_CODES.has(error?.code)) {
                            throw error;
                        }
                        this.logger.client.debug('[ClientV2RuntimeManagers] Account deletion task deferred mid-transition', {
                            taskId: task.taskId,
                            action: task.action,
                            code: error.code
                        });
                        continue;
                    }
                    this._pendingAccountDeletionTasks.delete(task.taskId);
                }
                return true;
            })().catch((error) => {
                this.logger.client.error('[ClientV2RuntimeManagers] Account deletion task drain failed', {
                    error: error?.message || String(error),
                    code: error?.code || null
                });
                return false;
            }).finally(() => {
                if (this._accountDeletionTaskDrainPromise === promise) {
                    this._accountDeletionTaskDrainPromise = null;
                }
            });
            this._accountDeletionTaskDrainPromise = promise;
            return await promise;
        };
        const queueAccountDeletionTasks = async (tasks) => {
            if (!Array.isArray(tasks)) {
                throw new Error('[ClientV2RuntimeManagers] account deletion tasks must be an array');
            }
            this._pendingAccountDeletionTasks = new Map(
                tasks.filter((task) => task?.state === 'pending').map((task) => [task.taskId, task])
            );
            return await executeAccountDeletionTasks();
        };
        const authenticatedAssetPath = authenticatedAssetPathModule.AuthenticatedAssetPath || null;
        if (!authenticatedAssetPath || typeof authenticatedAssetPath.normalizeUserAvatarAssetPath !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] AuthenticatedAssetPath module did not export AuthenticatedAssetPath');
        }
        if (
            !screenShareEncodingConfigModule
            || typeof screenShareEncodingConfigModule.resolveScreenShareEncodingSettings !== 'function'
            || typeof screenShareEncodingConfigModule.buildNativeSenderProduceOptions !== 'function'
        ) {
            throw new Error('[ClientV2RuntimeManagers] ScreenShareEncodingConfig module did not export required helpers');
        }

        const getById = (id) => this._getElementById(id);
        const query = (selector) => this._querySelector(selector);
        const getRuntimeLocation = () => this._getRuntimeLocation();
        const dispatchGlobalEvent = (event) => this._dispatchGlobalEvent(event);
        const addGlobalEventListener = (eventName, handler, optionsArg) => {
            this._addGlobalEventListener(eventName, handler, optionsArg);
        };
        const removeGlobalEventListener = (eventName, handler, optionsArg) => {
            this._removeGlobalEventListener(eventName, handler, optionsArg);
        };
        const getViewportSize = () => this._getViewportSize();
        const resolveRuntimeAssetUrl = (webPath, appPath) => {
            const location = getRuntimeLocation() || {};
            const pathname = typeof location.pathname === 'string' ? location.pathname : '';
            const origin = typeof location.origin === 'string' ? location.origin : '';
            const href = typeof location.href === 'string' ? location.href : '';
            const baseHref = href || (origin ? `${origin}${pathname || '/'}` : './');
            const assetPath = pathname.startsWith('/webclient') ? webPath : appPath;
            return new URL(assetPath, baseHref).href;
        };
        const getScreenWatchWorkerRenderingDependencies = () => ({
            workerUrl: resolveRuntimeAssetUrl(
                '/client-js/workers/ScreenShareRenderWorker.js',
                './js/workers/ScreenShareRenderWorker.js'
            ),
            WorkerClass: this._getWorkerClass(),
            MediaStreamTrackProcessorClass: this._getMediaStreamTrackProcessorClass(),
            HTMLCanvasElementClass: this._getHTMLCanvasElementClass(),
            OffscreenCanvasClass: this._getOffscreenCanvasClass()
        });
        const isScreenShareReceiveRenderingModeSupported = (mode) => {
            if (mode !== 'worker' && mode !== 'video') {
                throw new Error('[ClientV2RuntimeManagers] screen share receive rendering mode must be "worker" or "video"');
            }
            return mode === 'video' || WorkerRenderManager.isSupported(getScreenWatchWorkerRenderingDependencies());
        };
        const assertScreenShareReceiveRenderingModeSupported = (mode) => {
            if (!isScreenShareReceiveRenderingModeSupported(mode)) {
                const error = new Error('Canvas worker screen share rendering is unavailable on this device');
                error.code = 'SCREEN_WATCH_WORKER_UNSUPPORTED';
                throw error;
            }
            return mode;
        };
        const setScreenShareReceiveRenderingMode = async (mode) => {
            assertScreenShareReceiveRenderingModeSupported(mode);
            const state = this._getScreenWatchPreferencesState();
            const screenWatchManager = getScreenWatchManager();
            if (!screenWatchManager) {
                return state.setScreenShareReceiveRenderingMode(mode);
            }
            return await screenWatchManager.restartActiveWatchesForRenderingMode(
                mode,
                () => state.getScreenShareReceiveRenderingMode(),
                (selectedMode) => state.setScreenShareReceiveRenderingMode(selectedMode)
            );
        };
        let micProcessingWasmBinaryPromise = null;
        const loadMicProcessingWasmBinary = async () => {
            if (micProcessingWasmBinaryPromise) {
                return await micProcessingWasmBinaryPromise;
            }

            micProcessingWasmBinaryPromise = (async () => {
                const wasmUrl = resolveRuntimeAssetUrl(
                    '/client-js/audio/vendor/dtln_rs.wasm',
                    './js/audio/vendor/dtln_rs.wasm'
                );
                const response = await this._getBrowserRuntime().fetch(wasmUrl, {
                    credentials: 'same-origin'
                });
                if (!response?.ok) {
                    throw new Error(`Failed to fetch DTLN wasm (${response?.status || 'unknown status'})`);
                }
                return await response.arrayBuffer();
            })().catch((error) => {
                micProcessingWasmBinaryPromise = null;
                throw error;
            });

            return await micProcessingWasmBinaryPromise;
        };
        const getAuthenticatedAssetPath = () => authenticatedAssetPath;
        const webSocketClass = this._getBrowserRuntime().getWebSocketClass();
        const webSocketReadyStates = createWebSocketReadyStates(webSocketClass);
        const managerConfigs = [
            {
                name: 'tabManager',
                class: TabManager,
                dependencies: {
                    logger: this.logger,
                    getChatUI: () => (() => this._getChatUI()),
                    getRoomsData: () => (() => this._getRoomDirectoryState().getRoomsData()),
                    getRemoteStreamManager: () => (() => this._getManager('remoteStreamManager'))
                }
            },
            {
                name: 'themeManager',
                class: ThemeManager,
                initialize: true,
                dependencies: {
                    logger: this.logger,
                    getChatUI: () => (() => this._getChatUI()),
                    elements: {
                        colorPickersContainer: getById('colorPickersContainer'),
                        defaultTheme: getById('defaultTheme'),
                        darkTheme: getById('darkTheme'),
                        whiskeyTheme: getById('whiskeyTheme'),
                        catppuccinMacchiatoTheme: getById('catppuccinMacchiatoTheme'),
                        catppuccinMochaTheme: getById('catppuccinMochaTheme'),
                        catppuccinLatteTheme: getById('catppuccinLatteTheme'),
                        flatThemeVariant: getById('flatThemeVariant'),
                        customThemePanel: getById('themeCustomizationPanel'),
                        themeSelector: getById('themeSelector'),
                        resetCustomThemeBtn: getById('resetCustomTheme')
                    }
                }
            },
            {
                name: 'preferencesManager',
                class: PreferencesManager,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    elements: {},
                    setLogOutputConfig: () => ((config) => {
                        const applied = this._getLogOutputConfigState().setOutputConfig(config);
                        this._getAppLogger().announceOutputConfig(applied);
                    }),
                    getAppLogger: () => (() => this._getAppLogger()),
                    getPushToTalkManager: () => (() => this._getManager('pushToTalkManager')),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getLoopbackManager: () => (() => this._getManager('loopbackManager')),
                    isScreenShareHiddenVideoDiagnosticsEnabled: () => (() => {
                        return this._getScreenWatchPreferencesState().isHiddenVideoDiagnosticsEnabled();
                    }),
                    setScreenShareHiddenVideoDiagnosticsEnabled: () => ((enabled) => {
                        return this._getScreenWatchPreferencesState().setHiddenVideoDiagnosticsEnabled(enabled);
                    }),
                    getScreenShareReceiveRenderingMode: () => (() => {
                        return this._getScreenWatchPreferencesState().getScreenShareReceiveRenderingMode();
                    }),
                    assertScreenShareReceiveRenderingModeSupported: () => (
                        assertScreenShareReceiveRenderingModeSupported
                    ),
                    isScreenShareReceiveRenderingModeSupported: () => isScreenShareReceiveRenderingModeSupported,
                    setScreenShareReceiveRenderingMode: () => setScreenShareReceiveRenderingMode,
                    setStreamQualityPreferences: () => ((preferences) => {
                        return this._getScreenWatchPreferencesState().setStreamQualityPreferences(preferences);
                    }),
                    setScreenShareReceivePreference: () => ((preference) => {
                        return this.setScreenShareReceivePreference(preference);
                    }),
                    setMediaEmbedsClickToLoadEnabled: () => ((enabled) => {
                        const chatUI = this._getChatUI();
                        if (typeof chatUI.setMediaEmbedsClickToLoadEnabled !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] chatUI.setMediaEmbedsClickToLoadEnabled is required');
                        }
                        return chatUI.setMediaEmbedsClickToLoadEnabled(enabled);
                    })
                }
            },
            {
                name: 'appUpdateController',
                class: AppUpdateController,
                dependencies: {
                    logger: this.logger,
                    getAutoUpdateState: () => (() => this._getElectronBridge().getAutoUpdateState()),
                    checkForAppUpdates: () => (() => this._getElectronBridge().checkForAppUpdates()),
                    downloadAppUpdate: () => (() => this._getElectronBridge().downloadAppUpdate()),
                    applyAppUpdate: () => (() => this._getElectronBridge().applyAppUpdate()),
                    onAutoUpdateStatus: () => ((callback) => this._getElectronBridge().onAutoUpdateStatus(callback)),
                    setPreference: () => ((key, value) => this._getElectronBridge().setPreference(key, value)),
                    openLicenseDocument: () => ((documentId) => this._getElectronBridge().openLicenseDocument(documentId))
                }
            },
            {
                name: 'socialProviderLoginOwner',
                class: SocialProviderLoginOwner,
                dependencies: {
                    logger: this.logger,
                    isAvailable: () => (() => {
                        const bridge = this._getElectronBridge();
                        return typeof bridge?.auth?.prepareDesktopSocialOAuth === 'function'
                            && typeof bridge?.auth?.openDesktopSocialAuthorization === 'function'
                            && typeof bridge?.auth?.awaitDesktopSocialOAuth === 'function'
                            && typeof bridge?.auth?.completeDesktopSocialOAuth === 'function'
                            && typeof bridge?.auth?.cancelDesktopSocialOAuth === 'function';
                    }),
                    getDocument: () => (() => this._getRuntimeProperty('document')),
                    getServerAuthUrl: () => ((endpoint) => {
                        if (typeof endpoint !== 'string' || !endpoint.startsWith('/')) {
                            throw new Error('[ClientV2RuntimeManagers] Social login endpoint must start with /');
                        }
                        const activeProfile = this._getServerListStore()?.getActiveServer?.();
                        return `${createProfileServerUrl(activeProfile, 'social login active server profile')}${endpoint}`;
                    }),
                    getAuthScope: () => (() => {
                        const activeProfile = this._getServerListStore()?.getActiveServer?.();
                        return createProfileAuthScope(activeProfile, 'desktop social login profile');
                    }),
                    fetch: () => ((input, init) => this._getBrowserRuntime().fetch(input, init)),
                    openDesktopSocialAuthorization: () => ((payload) => (
                        this._getElectronBridge().auth.openDesktopSocialAuthorization(payload)
                    )),
                    prepareDesktopSocialOAuth: () => ((payload) => (
                        this._getElectronBridge().auth.prepareDesktopSocialOAuth(payload)
                    )),
                    awaitDesktopSocialOAuth: () => ((payload) => (
                        this._getElectronBridge().auth.awaitDesktopSocialOAuth(payload)
                    )),
                    completeDesktopSocialOAuth: () => ((payload) => (
                        this._getElectronBridge().auth.completeDesktopSocialOAuth(payload)
                    )),
                    cancelDesktopSocialOAuth: () => ((payload) => (
                        this._getElectronBridge().auth.cancelDesktopSocialOAuth(payload)
                    )),
                    completeDesktopSocialSession: () => this._getCompleteDesktopSocialSessionCommand(),
                    admitSocialLogin: () => (() => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.admitSocialLogin !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Social login admission owner is unavailable');
                        }
                        return owner.admitSocialLogin();
                    }),
                    finishSocialLogin: () => ((operation, disposition) => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.finishSocialLogin !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Social login admission owner is unavailable');
                        }
                        return owner.finishSocialLogin(operation, disposition);
                    }),
                    createSessionCommitLease: () => (() => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.createSessionCommitLease !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Auth session commit lease owner is unavailable');
                        }
                        return owner.createSessionCommitLease();
                    }),
                    revokeSessionCommitLease: () => ((lease) => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.revokeSessionCommitLease !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Auth session commit lease owner is unavailable');
                        }
                        owner.revokeSessionCommitLease(lease);
                    }),
                    createAbortController: () => (() => {
                        const AbortControllerClass = this._getRuntimeProperty('AbortController');
                        if (typeof AbortControllerClass !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Social login requires AbortController');
                        }
                        return new AbortControllerClass();
                    }),
                    setTimer: () => ((callback, delayMs) => this._getBrowserRuntime().scheduleTimeout(callback, delayMs)),
                    clearTimer: () => ((handle) => this._getBrowserRuntime().clearScheduledTimeout(handle))
                }
            },
            {
                name: 'authProfileOwner',
                class: AuthProfileOwner,
                dependencies: {
                    logger: this.logger,
                    authSessionState: () => this._getAuthSessionState(),
                    getDocument: () => (() => this._getRuntimeProperty('document')),
                    getServerAuthUrl: () => ((endpoint) => {
                        if (typeof endpoint !== 'string' || !endpoint.startsWith('/')) {
                            throw new Error('[ClientV2RuntimeManagers] Auth profile endpoint must start with /');
                        }
                        const activeProfile = this._getServerListStore()?.getActiveServer?.();
                        return `${createProfileServerUrl(activeProfile, 'auth profile active server profile')}${endpoint}`;
                    }),
                    getAuthenticatedAssetPath: () => getAuthenticatedAssetPath,
                    fetch: () => ((input, init) => this._getBrowserRuntime().fetch(input, init)),
                    createAbortController: () => (() => {
                        const AbortControllerClass = this._getRuntimeProperty('AbortController');
                        if (typeof AbortControllerClass !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Auth profile owner requires AbortController');
                        }
                        return new AbortControllerClass();
                    }),
                    createFormData: () => (() => this._getBrowserRuntime().createFormData()),
                    createObjectUrl: () => ((blob) => this._getBrowserRuntime().createObjectUrl(blob)),
                    revokeObjectUrl: () => ((url) => this._getBrowserRuntime().revokeObjectUrl(url)),
                    dispatchProfileEvent: () => ((eventName, detail) => {
                        this._dispatchGlobalEvent(this._createCustomEvent(eventName, { detail }));
                    })
                }
            },
            {
                name: 'twoFactorUiOwner',
                class: TwoFactorUiOwner,
                dependencies: {
                    logger: this.logger,
                    authSessionState: () => this._getAuthSessionState(),
                    getDocument: () => (() => this._getRuntimeProperty('document')),
                    importModule: () => ((url) => import(url)),
                    showLoginForm: () => (async ({ sessionCommitLease }) => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.showLoginForm !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] AuthSessionPresentationOwner.showLoginForm() is required');
                        }
                        await owner.showLoginForm({ sessionCommitLease });
                    }),
                    createSessionCommitLease: () => (() => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.createSessionCommitLease !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Auth session commit lease owner is unavailable');
                        }
                        return owner.createSessionCommitLease();
                    }),
                    revokeSessionCommitLease: () => ((lease) => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.revokeSessionCommitLease !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] Auth session commit lease owner is unavailable');
                        }
                        owner.revokeSessionCommitLease(lease);
                    }),
                    sessionCommands: () => ({
                        verifyTwoFactor: this._getVerifyTwoFactorCommand(),
                        sendTwoFactorOtp: this._getSendTwoFactorOtpCommand(),
                        enrollTwoFactor: this._getEnrollTwoFactorCommand(),
                        confirmTwoFactorEnrollment: this._getConfirmTwoFactorEnrollmentCommand(),
                        disableTwoFactor: this._getDisableTwoFactorCommand()
                    })
                }
            },
            {
                name: 'authSessionPresentationOwner',
                class: AuthSessionPresentationOwner,
                install: true,
                dependencies: {
                    logger: this.logger,
                    authSessionState: () => this._getAuthSessionState(),
                    getDocument: () => (() => this._getRuntimeProperty('document')),
                    fetch: () => ((input, init) => this._getBrowserRuntime().fetch(input, init)),
                    scheduleTimeout: () => ((callback, delayMs) => this._getBrowserRuntime().scheduleTimeout(callback, delayMs)),
                    clearScheduledTimeout: () => ((handle) => this._getBrowserRuntime().clearScheduledTimeout(handle)),
                    getActiveServerProfile: () => (() => this._getServerListStore().getActiveServer()),
                    createProfileServerUrl: () => ((profile) => (
                        createProfileServerUrl(profile, 'auth session presentation profile')
                    )),
                    createProfileAuthScope: () => ((profile) => (
                        createProfileAuthScope(profile, 'auth session presentation profile')
                    )),
                    getLocalSealStatus: () => (() => this._getElectronBridge().auth.getLocalSeal({})),
                    createLocalSealPassphrase: () => ((passphrase) => this._getElectronBridge().auth.createLocalSealPassphrase({ passphrase })),
                    unlockLocalSeal: () => ((passphrase) => this._getElectronBridge().auth.unlockLocalSeal({ passphrase })),
                    awaitAuthPersistence: () => ((options) => this._getElectronBridge().auth.awaitPersistence(options)),
                    retryAuthPersistence: () => ((options) => this._getElectronBridge().auth.retryPersistence(options)),
                    resumeIdentityAfterAuthPersistence: () => ((options) => this._getManager('deviceIdentityManager').resumeAfterAuthPersistence(options)),
                    clearStoredCredentials: () => ((options) => this._getElectronBridge().auth.clearCredentials(options)),
                    disconnect: () => ((options) => this.getSessionSocketConnectionOperations().disconnect(options)),
                    setSidebarConnectionStatus: () => ((status) => {
                        const sidebar = this._getManager('serverSidebarManager');
                        if (!sidebar || typeof sidebar.updateConnectionStatus !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] ServerSidebarManager.updateConnectionStatus() is required');
                        }
                        sidebar.updateConnectionStatus(status);
                    }),
                    showSignInPanel: () => (() => {
                        const sidebar = this._getManager('serverSidebarManager');
                        if (!sidebar || typeof sidebar.showSignInPanel !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] ServerSidebarManager.showSignInPanel() is required');
                        }
                        sidebar.showSignInPanel();
                    }),
                    dispatchE2eeSessionSignedOut: () => ((reason) => {
                        const retirement = this._getManager('deviceIdentityManager').retireSignedOutSession();
                        this._dispatchGlobalEvent(this._createCustomEvent('e2ee-session-signed-out', {
                            detail: { reason }
                        }));
                        return retirement;
                    }),
                    sessionCommands: () => ({
                        restorePersistedSession: this._getRestorePersistedSessionCommand(),
                        login: this._getLoginCommand(),
                        registerAccount: this._getRegisterAccountCommand(),
                        logout: this._getLogoutCommand()
                    }),
                    socialProviderLoginOwner: () => this._getManager('socialProviderLoginOwner'),
                    authProfileOwner: () => this._getManager('authProfileOwner'),
                    twoFactorUiOwner: () => this._getManager('twoFactorUiOwner')
                }
            },
            {
                name: 'settingsPanelManager',
                class: SettingsPanelManager,
                dependencies: {
                    logger: this.logger,
                    getLoopbackManager: () => (() => this._getManager('loopbackManager'))
                }
            }
        ];

        // Initialize optional managers if they exist
        const optionalManagers = [
            {
                name: 'dragDropManager',
                class: DragDropManager,
                dependencies: {
                    logger: this.logger,
                    registerDraggableHandlers: () => ((makeDraggableAndResizable, teardownDraggableAndResizable) => {
                        this._registerDraggableHandlers(makeDraggableAndResizable, teardownDraggableAndResizable);
                    }),
                    getViewportSize: () => ((doc) => {
                        const view = doc?.defaultView || null;
                        if (!view) {
                            return getViewportSize();
                        }
                        return {
                            width: Number.isFinite(view?.innerWidth) ? view.innerWidth : 0,
                            height: Number.isFinite(view?.innerHeight) ? view.innerHeight : 0
                        };
                    }),
                    createCustomEvent: () => ((eventName, eventInit) => this._createCustomEvent(eventName, eventInit)),
                    dispatchGlobalEvent: () => dispatchGlobalEvent
                }
            },
            {
                name: 'remoteStreamManager',
                class: RemoteStreamManager,
                dependencies: {
                    logger: this.logger,
                    dragDropManager: () => this._getManager('dragDropManager'),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    setCreateRemoteStreamElement: () => ((createRemoteStreamElement) => {
                        this._registerRemoteStreamElementFactory(createRemoteStreamElement);
                        attachRemoteStreamElementFactory(createRemoteStreamElement);
                    }),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    makeDraggableAndResizable: () => ((element) => {
                        this._makeRemoteStreamDraggable(element);
                    }),
                    teardownDraggableAndResizable: () => ((element) => {
                        this._teardownRemoteStreamDraggable(element);
                    }),
                    openWindow: () => ((url, target, features) => this._getBrowserRuntime().openWindow(url, target, features)),
                    createCustomEvent: () => ((eventName, eventInit) => this._createCustomEvent(eventName, eventInit)),
                    dispatchGlobalEvent: () => dispatchGlobalEvent,
                    getScreenSharePopoutMenuController: () => (() => this._getManager('screenSharePopoutMenuController')),
                    getScreenWatchRenderer: () => (() => lifetime.renderer.get()),
                    getScreenWatchManager: () => (() => lifetime.watch.get())
                }
            },
            {
                name: 'screenShareWatcherUXManager',
                class: ScreenShareWatcherUXManager,
                dependencies: {
                    logger: this.logger,
                    elements: {
                        shareButton: getById('btn_shareScreen'),
                        shareStatus: getById('share_screen_status'),
                        sidebarHeader: query('.sidebar-header')
                    },
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getCaptureProviderLifecycleOwner: () => (() => {
                        const captureControlManager = this._getManager('captureControlManager');
                        return captureControlManager?.getCaptureProviderLifecycleOwner() || null;
                    })
                }
            },
            {
                name: 'captureSourceManager',
                class: CaptureSourceManager,
                initialize: true,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    elements: {
                        windowSelect: getById('windowSelect'),
                        monitorSelect: getById('monitorSelect')
                    }
                }
            },
            {
                name: 'socketIngressDispatcher',
                class: SocketIngressDispatcher,
                dependencies: {
                    logger: this.logger,
                    elements: {
                        $txtConnection: getById('connection_status')
                    },
                    getCurrentUser: () => (() => this._getAuthSessionState().getCurrentUser()),
                    getAuthToken: () => (() => this._getAuthSessionState().getAuthToken()),
                    clearSignedOutSession: () => (async ({ reason }) => {
                        const owner = this._getManager('authSessionPresentationOwner');
                        if (!owner || typeof owner.clearSignedOutSession !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] AuthSessionPresentationOwner.clearSignedOutSession() is required');
                        }
                        await owner.clearSignedOutSession({ reason });
                    }),
                    clientId: this._getClientId(),
                    getClientV2SocketGateway: () => (() => socketGateway),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getActiveServerProfile: () => (() => this._getServerListStore().getActiveServer?.() || null),
                    setClientId: () => ((clientId) => {
                        this._setClientId(clientId);
                        this.getSessionSocketConnectionOperations().updateClientId(this._getClientId());
                    }),
                    refreshRooms: () => refreshRoomsForAccountAccess,
                    applyServerMetadata: () => (async (metadata, context = {}) => {
                        const serverSidebarManager = this._getManager('serverSidebarManager');
                        if (serverSidebarManager?.applyServerMetadata) {
                            await serverSidebarManager.applyServerMetadata(metadata, {
                                assertOperationLease: () => {
                                    socketGateway.assertConnectionGeneration(
                                        context.connectionGeneration,
                                        'welcome server sidebar metadata'
                                    );
                                }
                            });
                            socketGateway.assertConnectionGeneration(
                                context.connectionGeneration,
                                'welcome server sidebar metadata completion'
                            );
                        }
                    }),
                    recordE2eeScope: () => ((clientProfileId, scope) => {
                        const serverListStore = this._getServerListStore();
                        if (!serverListStore || typeof serverListStore.recordE2eeScope !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] ServerListStore.recordE2eeScope() is required');
                        }
                        return serverListStore.recordE2eeScope(clientProfileId, scope);
                    }),
                    setAuthContext: () => (({ token, socket, userId }) => {
                        this._getAuthSessionState().setAuthContext({ token, userId });
                    }),
                    dispatchCustomEvent: () => ((eventName, detail) => {
                        dispatchGlobalEvent(this._createCustomEvent(eventName, { detail }));
                    }),
                    resolveSocketCallback: () => ((msg) => {
                        return !!socketMessages.resolveSocketCallback(msg);
                    }),
                    getSocketCallbackDebugKeys: () => (() => {
                        return socketMessages.getSocketCallbackDebugKeys();
                    }),
                    applyScreenSharePolicy: () => ((screenSharePolicy, featureFlags) => {
                        if (!screenSharePolicy || typeof screenSharePolicy !== 'object') {
                            return;
                        }
                        const screenSharePolicyState = this._getScreenSharePolicyState();
                        const snapshot = screenSharePolicyState.applyScreenSharePolicy(screenSharePolicy, featureFlags);
                        dispatchGlobalEvent(this._createCustomEvent('screen-share-bitrate-policy', {
                            detail: snapshot.screenSharePolicy
                        }));
                    }),
                    applyCapabilityGates: () => ((gates) => {
                        this._getCapabilityGateState().applyCapabilityGates(gates);
                    }),
                    getUserStatusDisplay: () => (() => getById('userStatusDisplay')),
                    showAlert: () => ((message) => this._getBrowserRuntime().showAlert(message)),
                    isHotPathDebugEnabled: () => (() => false),
                    drainAccountDeletionTasks: () => queueAccountDeletionTasks,
                    onWelcomeAccepted: () => (async (details) => {
                        const connectionGeneration = details?.connectionGeneration;
                        socketGateway.assertConnectionGeneration(connectionGeneration, 'accepted welcome start');
                        this._accountAccessMode = details?.accountAccessMode || 'denied';
                        const connectionManager = this._getConnectionSocketEngine();
                        if (!connectionManager || typeof connectionManager.handleAcceptedWelcome !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] connectionSocketEngine.handleAcceptedWelcome() is required');
                        }
                        connectionManager.handleAcceptedWelcome(details?.socket || null, {
                            allowChatActivation: details?.accountAccessMode === 'normal'
                        });

                        if (details?.accountAccessMode === 'account_deletion_cleanup') {
                            return;
                        }

                        const callManager = this._getManager('callManager');
                        if (!callManager || typeof callManager.handleSocketReconnected !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] callManager.handleSocketReconnected() is required');
                        }
                        const transition = await callManager.handleSocketReconnected({ connectionGeneration });
                        socketGateway.assertConnectionGeneration(connectionGeneration, 'accepted welcome call resync');
                        await this._deps.getApplyConversationCallTransition()(
                            'client-v2-accepted-welcome:conversation-call-resync',
                            transition,
                            { connectionGeneration }
                        );
                        socketGateway.assertConnectionGeneration(connectionGeneration, 'accepted welcome call transition');
                    })
                }
            },
            {
                name: 'deviceIdentityManager',
                class: DeviceIdentityManager,
                dependencies: {
                    logger: this.logger,
                    electronBridge: this._getElectronBridge(),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    createCustomEvent: () => ((eventName, init) => this._createCustomEvent(eventName, init)),
                    dispatchGlobalEvent: () => dispatchGlobalEvent,
                    getSocket: () => (() => this.getConnectionSocket()),
                    webSocketOpenState: webSocketReadyStates.open,
                    sendSocketRequest: () => ((socket, payload, options = {}) => socketMessages.sendSocketMessage(socket, payload, options)),
                    getCurrentUser: () => (() => this._getAuthSessionState().getCurrentUser()),
                    getCurrentUserId: () => (() => this._getAuthSessionState().getCurrentUserId()),
                    ensureVerifiedSession: () => (async (options) => await this._getEnsureVerifiedSessionCommand()(options)),
                    getAuthDisplayName: () => (() => resolvePreferredAuthDisplayName(
                        this._getAuthSessionState().getCurrentUser()
                    )),
                    getConversationCryptoManager: () => (() => this._getManager('conversationCryptoManager')),
                    getMLSGroupManager: () => (() => this._getManager('mlsGroupManager')),
                    localStateSetAsideNotice: () => this._getLocalStateSetAsideNotice(),
                    roomClassificationPinStore: () => ({
                        inventoryUnavailable: (serverProfileId, cause) => {
                            const profiles = this._getServerListStore().getServers().filter(profile =>
                                profile.e2eeScopes.some(scope => scope.serverProfileId === serverProfileId));
                            if (profiles.length === 0) throw new Error('[ClientV2] Local encryption inventory requires a pinned client server profile');
                            for (const profile of profiles) this._getRoomClassificationPinStore().inventoryUnavailable(profile.id, cause);
                        },
                        admitEncryptionState: async (serverProfileId, entries) => {
                            const profiles = this._getServerListStore().getServers().filter(profile =>
                                profile.e2eeScopes.some(scope => scope.serverProfileId === serverProfileId));
                            if (profiles.length === 0) throw new Error('[ClientV2] Local encryption inventory requires a pinned client server profile');
                            for (const profile of profiles) {
                                await this._getRoomClassificationPinStore().admitEncryptionState(profile.id, entries);
                                await this._getManager('roomDirectoryManager').refreshEncryptionClassification(profile.id, this._getClientId());
                            }
                        }
                    }),
                    scopeCustody: () => this._getE2eeScopeCustody(),
                    createWorkerClient: () => (({ workerClientOptions, onWorkerCrashed, onWorkerUnavailable }) => {
                        if (typeof workerClientOptions?.onSetAsideCount !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] workerClientOptions.onSetAsideCount() is required');
                        }
                        if (typeof onWorkerCrashed !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] onWorkerCrashed() is required');
                        }
                        if (typeof onWorkerUnavailable !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] onWorkerUnavailable() is required');
                        }
                        return new E2eeMlsWorkerPool({
                            onWorkerCrashed,
                            onWorkerUnavailable,
                            workerClientOptions: {
                                ...workerClientOptions,
                                workerUrl: resolveRuntimeAssetUrl(
                                    '/client-js/e2ee/E2eeMlsWorker.js',
                                    './js/e2ee/E2eeMlsWorker.js'
                                )
                            }
                        });
                    })
                }
            },
            {
                name: 'deviceLinkingManager',
                class: DeviceLinkingManager,
                dependencies: {
                    logger: this.logger,
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    getConversationCryptoManager: () => (() => this._getManager('conversationCryptoManager')),
                    getSettingsPanelManager: () => (() => this.getSettingsPanelManager()),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener
                }
            },
            {
                name: 'mlsGroupManager',
                class: MLSGroupManager,
                dispose: (manager) => manager.teardown(),
                dependencies: {
                    logger: this.logger,
                    socketGateway,
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    recordRetainedRoomDrain: () => (async (input, canPublish) => {
                        if (typeof canPublish !== 'function') throw new TypeError('Retained history publication requires its drain owner');
                        await this._getManager('conversationCryptoManager').recordRetainedRoomDrain(input);
                        if (!canPublish()) return;
                        dispatchGlobalEvent(this._createCustomEvent('client-v2-room-history-imported', { detail: { roomId: input.roomId, retainedDrain: { status: input.status, code: input.code } } }));
                    }),
                    decryptRoomCatchUpApplications: () => (async (input) => {
                        const conversationCryptoManager = this._getManager('conversationCryptoManager');
                        if (!conversationCryptoManager || typeof conversationCryptoManager.decryptRoomCatchUpApplications !== 'function') {
                            throw new Error('[ClientV2RuntimeManagers] conversationCryptoManager room catch-up decrypt is unavailable');
                        }
                        return await conversationCryptoManager.decryptRoomCatchUpApplications(input);
                    }),
                    getCurrentUser: () => (() => this._getAuthSessionState().getCurrentUser()),
                    roomResetGate: () => ((key) => this._getTextRoomMlsRoomResetOwner().gate(key)),
                    roomResetListener: () => this._getTextRoomMlsRoomResetOwner(),
                    publishLocalApplicationEvent: () => ((applicationEvent) => {
                        const conversationCryptoManager = this._getManager('conversationCryptoManager');
                        if (
                            !conversationCryptoManager ||
                            typeof conversationCryptoManager.publishLocalApplicationEvent !== 'function'
                        ) {
                            throw new Error('[ClientV2RuntimeManagers] conversationCryptoManager local application publisher is unavailable');
                        }
                        return conversationCryptoManager.publishLocalApplicationEvent(applicationEvent);
                    }),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener
                }
            },
            {
                name: 'historyTransferManager',
                class: HistoryTransferManager,
                dispose: (manager) => manager.teardown(),
                dependencies: {
                    logger: this.logger,
                    socketGateway,
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    getMLSGroupManager: () => (() => this._getManager('mlsGroupManager')),
                    getConversationCryptoManager: () => (() => this._getManager('conversationCryptoManager')),
                    getRoomsData: () => (() => this._getRoomDirectoryState().getRoomsData()),
                    getRemovedRooms: () => (() => this._getRoomDirectoryState().getRemovedRooms()),
                    createCustomEvent: () => ((eventName, init) => this._createCustomEvent(eventName, init)),
                    dispatchGlobalEvent: () => dispatchGlobalEvent,
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener
                }
            },
            {
                name: 'historyTransferPanel',
                class: HistoryTransferPanel,
                dispose: (panel) => panel.destroy(),
                dependencies: {
                    logger: this.logger,
                    getHistoryTransferManager: () => (() => this._getManager('historyTransferManager')),
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener
                }
            },
            {
                name: 'recoveryBackupManager',
                class: RecoveryBackupManager,
                dependencies: {
                    logger: this.logger,
                    socketGateway,
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    getConversationCryptoManager: () => (() => this._getManager('conversationCryptoManager')),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    createCustomEvent: () => ((eventName, init) => this._createCustomEvent(eventName, init)),
                    dispatchGlobalEvent: () => dispatchGlobalEvent,
                    // production content snapshot provider — without it no
                    // recovery backup is ever produced.
                    getRecoveryBackupContents: () => createRecoveryBackupContentsProvider({
                        getDeviceIdentityManager: () => this._getManager('deviceIdentityManager')
                    })
                }
            },
            {
                name: 'recoverySecurityPanel',
                class: RecoverySecurityPanel,
                dependencies: {
                    logger: this.logger,
                    getRecoveryBackupManager: () => (() => this._getManager('recoveryBackupManager')),
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    createCustomEvent: () => ((eventName, init) => this._createCustomEvent(eventName, init)),
                    dispatchGlobalEvent: () => dispatchGlobalEvent,
                    getLocalStorageItem: () => ((key) => this._getLocalStorageItem(key)),
                    setLocalStorageItem: () => ((key, value) => this._setLocalStorageItem(key, value))
                }
            },
            {
                name: 'conversationCryptoManager',
                class: ConversationCryptoManager,
                dispose: (manager) => manager.teardown(),
                dependencies: {
                    ensureOutboxExecutionReady: () => this._getOutboxExecutionReadiness(),
                    logger: this.logger,
                    socketGateway,
                    getMLSGroupManager: () => (() => this._getManager('mlsGroupManager')),
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    getCurrentUser: () => (() => this._getAuthSessionState().getCurrentUser())
                }
            },
            {
                name: 'mediaEncryptionManager',
                class: MediaEncryptionManager,
                dependencies: {
                    logger: this.logger,
                    socketGateway,
                    getDeviceIdentityManager: () => (() => this._getManager('deviceIdentityManager')),
                    getMLSGroupManager: () => (() => this._getManager('mlsGroupManager')),
                    mediaTransformController: () => createMediaTransformController({
                        logger: this.logger,
                        getRoomKeyRing: (roomId) => lifetime.encryption.get().getRoomKeyRing(roomId),
                        consumeProducerBinding: (binding) => lifetime.encryption.get().consumeProducerBinding(binding),
                        verifyReceiverAttachment: (input) => lifetime.encryption.get().verifyReceiverAttachment(input),
                        requestConsumerKeyFrame: (input) => lifetime.encryption.get().requestConsumerKeyFrame(input),
                        createWorker: createBrowserTransformWorker,
                        createMessageChannel: createBrowserMessageChannel,
                        RTCRtpScriptTransformClass: resolveRtcRtpScriptTransformClass(),
                        transformWorkerUrl: resolveRuntimeAssetUrl(
                            '/client-js/e2ee/MediaEncryptionTransformWorker.js',
                            './js/e2ee/MediaEncryptionTransformWorker.js'
                        ),
                        transformFactory: null,
                        setLastError: (error) => lifetime.encryption.get().setLastError(error),
                        recordMediaKeyDiagnostic: (stage, details) =>
                            lifetime.encryption.get().recordMediaKeyDiagnostic(stage, details)
                    })
                }
            },
            {
                name: 'peerUIManager',
                class: PeerUIManager,
                dependencies: {
                    logger: this.logger,
                    getStateManager: () => (() => getActiveVoiceSession()?.stateManager || null),
                    getCurrentRoomId: () => (() => getActiveVoiceSession()?.stateManager?.roomId || null),
                    getUserVolume: () => ((userId) => {
                        if (!userId) {
                            return { volumeLevel: 1.0, isMuted: false };
                        }
                        const activeServerProfileId = this._getServerListStore().getActiveServer?.()?.id || null;
                        if (!activeServerProfileId) {
                            return { volumeLevel: 1.0, isMuted: false };
                        }
                        const userVolumeManager = this._getManager('userVolumeManager');
                        if (!userVolumeManager || typeof userVolumeManager.getUserVolume !== 'function') {
                            return { volumeLevel: 1.0, isMuted: false };
                        }
                        return userVolumeManager.getUserVolume({
                            serverProfileId: String(activeServerProfileId),
                            userId
                        }) || { volumeLevel: 1.0, isMuted: false };
                    }),
                    setUserVolume: () => (async (userId, volumeLevel, isMuted) => {
                        const activeServerProfileId = this._getServerListStore().getActiveServer?.()?.id || null;
                        if (!activeServerProfileId) {
                            throw new Error('PeerUIManager dependency error: active server profile is unavailable');
                        }
                        const userVolumeManager = this._getManager('userVolumeManager');
                        if (!userVolumeManager || typeof userVolumeManager.setUserVolume !== 'function') {
                            throw new Error('PeerUIManager dependency error: UserVolumeManager is unavailable');
                        }
                        await userVolumeManager.setUserVolume({
                            serverProfileId: String(activeServerProfileId),
                            userId,
                            volumeLevel,
                            isMuted
                        });
                    }),
                    setPeerVolume: () => ((peerId, volume) => {
                        const roomClient = getActiveVoiceSession();
                        if (!roomClient?.audioConsumer?.setPeerVolume) {
                            return false;
                        }
                        roomClient.audioConsumer.setPeerVolume(peerId, volume);
                        return true;
                    }),
                    togglePeerMute: () => ((peerId, requestedMuted = null) => {
                        const roomClient = getActiveVoiceSession();
                        if (!roomClient?.audioConsumer?.togglePeerMute) {
                            return null;
                        }
                        if (typeof requestedMuted === 'boolean' && typeof roomClient.audioConsumer.setPeerMuted === 'function') {
                            return roomClient.audioConsumer.setPeerMuted(peerId, requestedMuted);
                        }
                        return roomClient.audioConsumer.togglePeerMute(peerId);
                    }),
                    consumeAndDisplayWebcamStream: () => (async (producerId, peerDisplayName = 'Webcam') => {
                        const roomClient = getActiveVoiceSession();
                        if (!roomClient?.watchWebcam) {
                            throw new Error('PeerUIManager dependency error: voiceSession.watchWebcam is unavailable');
                        }
                        return await roomClient.watchWebcam(producerId);
                    }),
                    watchScreenShare: () => (async (params) => {
                        const screenWatchManager = getScreenWatchManager();
                        if (!screenWatchManager) {
                            throw new Error('PeerUIManager dependency error: ScreenWatchManager is unavailable');
                        }
                        const requestedVideoLayers = params?.requestedVideoLayers
                            || this._getScreenWatchPreferencesState().getDefaultRequestedVideoLayers();
                        return await screenWatchManager.watchScreenShare({
                            ...(params || {}),
                            requestedVideoLayers
                        });
                    }),
                    getAuthenticatedAssetPath: () => getAuthenticatedAssetPath
                }
            },
            {
                name: 'renderedRoomOwner',
                class: RenderedRoomOwner,
                dependencies: {
                    logger: this.logger,
                    getPeerUIManager: () => (() => this._getManager('peerUIManager')),
                    getClientId: () => (() => this._getClientId()),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getVoiceLifecycleSnapshot: () => (() => {
                        return lifetime.getRealtimeSession()?.getLifecycleSnapshot() || null;
                    }),
                    getRoomDirectorySnapshot: () => (() => this._getRoomDirectoryState().getSnapshot()),
                    getConnectionGeneration: () => (() => socketGateway.getState().connectionGeneration),
                    getTabManager: () => (() => this._getManager('tabManager')),
                    getChatUI: () => (() => this._getChatUI()),
                    getClientV2VoiceState: () => this._getClientV2VoiceStateSelector(),
                    joinVoiceRoomCommand: () => this._getClientV2JoinVoiceRoomCommand(),
                    leaveVoiceRoomCommand: () => this._getClientV2LeaveVoiceRoomCommand(),
                    joinTextRoom: () => this._getClientV2JoinTextRoom(),
                    getCurrentUserId: () => (() => this._getAuthSessionState().getCurrentUserId())
                }
            },
            {
                name: 'roomDirectoryManager',
                class: RoomUIManager,
                dependencies: {
                    roomClassificationPinStore: () => this._getRoomClassificationPinStore(),
                    logger: this.logger,
                    getConnectionGeneration: () => (() => socketGateway.getState().connectionGeneration),
                    requestRooms: () => (async (socket) => {
                        return await socketMessages.sendSocketMessage(
                            socket,
                            { event: 'getAllRooms', data: {} },
                            { owner: 'room-directory' }
                        );
                    }),
                    createRoomRefreshOperationLease: () => ((socket, clientId) => {
                        const connectionGeneration = Number(socketGateway.getState()?.connectionGeneration);
                        const connectionScope = socketGateway.captureConnectionScope(connectionGeneration);
                        const normalizedClientId = (clientId ?? '') || null;
                        const activeServerProfileId = (this._getServerListStore().getActiveServer?.()?.id ?? '') || null;
                        const assertCurrent = (operation) => {
                            connectionScope.commit(`room directory refresh ${String(operation || 'operation')}`, () => {});
                            const currentClientId = (this._getClientId() ?? '') || null;
                            const currentActiveServerProfileId = (this._getServerListStore().getActiveServer?.()?.id ?? '') || null;
                            if (
                                socket !== this.getConnectionSocket()
                                || normalizedClientId !== currentClientId
                                || activeServerProfileId !== currentActiveServerProfileId
                            ) {
                                const error = new Error(
                                    '[ClientV2RuntimeManagers] Room directory refresh rejected for stale socket/profile scope'
                                    + ` (socket=${socket === this.getConnectionSocket()},`
                                    + ` clientId=${normalizedClientId === currentClientId},`
                                    + ` profile=${activeServerProfileId === currentActiveServerProfileId})`
                                );
                                error.code = 'CLIENT_V2_SOCKET_CONNECTION_STALE';
                                error.connectionGeneration = connectionGeneration;
                                error.currentConnectionGeneration = Number(
                                    socketGateway.getState()?.connectionGeneration
                                );
                                error.clientId = normalizedClientId;
                                error.currentClientId = currentClientId;
                                error.activeServerProfileId = activeServerProfileId;
                                error.currentActiveServerProfileId = currentActiveServerProfileId;
                                throw error;
                            }
                        };
                        return Object.freeze({
                            source: 'client-v2-room-refresh-operation-lease',
                            connectionGeneration,
                            clientId: normalizedClientId,
                            activeServerProfileId,
                            assertCurrent,
                            isCancellation: error => connectionScope.isCancellation(error)
                        });
                    }),
                    getCurrentUserId: () => (() => this._getAuthSessionState().getCurrentUserId()),
                    getMLSGroupManager: () => (() => this._getManager('mlsGroupManager')),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    resetTextRoomMlsEnrollmentAfterAccessLoss: () => ((loss) => {
                        return this.resetTextRoomMlsEnrollmentAfterAccessLoss(loss);
                    }),
                    queueTextRoomMlsEnrollment: () => ((rooms, clientId, source) => {
                        return this.queueTextRoomMlsEnrollment(rooms, clientId, source);
                    }),
                    getRoomsData: () => (() => this._getRoomDirectoryState().getRoomsData()),
                    setRemovedRooms: () => ((rooms) => this._getRoomDirectoryState().setRemovedRooms(rooms)),
                    setClassificationRefusedRooms: () => ((rooms) => this._getRoomDirectoryState().setClassificationRefusedRooms(rooms)),
                    getActiveServerProfileId: () => (() => this._getServerListStore().getActiveServer?.()?.id ?? null),
                    setRoomsData: () => ((rooms, authority) => {
                        return this._getRoomDirectoryState().setRoomsData(rooms, authority);
                    }),
                    resetRoomDirectoryState: () => ((authority) => {
                        return this._getRoomDirectoryState().reset(authority);
                    }),
                    renderRoomsList: () => {
                        const owner = this._getManager('renderedRoomOwner');
                        return owner.renderRoomsList.bind(owner);
                    }
                }
            },
            {
                name: 'serverSidebarManager',
                class: ServerSidebarManager,
                initialize: true,
                dependencies: {
                    logger: this.logger,
                    store: () => this._getServerListStore(),
                    getSettingsPanelManager: () => (() => this.getSettingsPanelManager()),
                    isConnectionSocketOpen: () => (() => this.getConnectionSocket()?.readyState === webSocketReadyStates.open),
                    isConnectedOrConnecting: () => this.getSessionSocketConnectionOperations().isConnectedOrConnecting,
                    reconnectToActiveServer: () => (async ({ autoSwitchToChat = false } = {}) => {
                        await this.getSessionSocketConnectionOperations().reconnect({
                            autoSwitchToChat: autoSwitchToChat === true
                        });
                    }),
                    disconnectActiveServer: () => (({ manual = false } = {}) => (
                        this.getSessionSocketConnectionOperations().disconnect({ manual: manual === true })
                    )),
                    switchServerProfile: () => (async (serverProfile, options = {}) => {
                        const profileId = (serverProfile?.id || '');
                        if (!profileId) {
                            throw new Error('[ClientV2RuntimeManagers] switchServerProfile requires serverProfile.id');
                        }
                        await this._getSelectServerProfileCommand()({
                            profileId,
                            forceRefresh: options.forceRefresh === true
                        });
                    }),
                    signOutServerProfile: () => (async (serverProfile) => {
                        await this._getLogoutCommand()({
                            reason: 'server-profile-removal'
                        });
                    }),
                    clearServerProfileSignIn: () => (async (serverProfile) => {
                        const authResult = await this._getElectronBridge().auth.purgeScopedData({
                            authScope: createProfileAuthScope(serverProfile, 'server profile removal')
                        });
                        return { status: 'cleared', authRowsDeleted: authResult.deletedRows };
                    }),
                    isAuthenticated: () => (() => Boolean(this._getAuthSessionState().getCurrentUser())),
                    isSignOutInFlight: () => (() => this._getAuthSessionState().isSignOutInFlight()),
                    readServerCompatibility: () => ((serverProfile, signal) => readServerWireCompatibility({
                        fetch: (url, init) => this._getBrowserRuntime().fetch(url, init),
                        serverUrl: createProfileServerUrl(serverProfile, 'server health URL'),
                        signal
                    })),
                    getServerMetadataUrl: () => (() => {
                        const activeProfile = this._getServerListStore().getActiveServer?.() || null;
                        return `${createProfileServerUrl(activeProfile, 'server metadata URL')}/api/server/metadata`;
                    }),
                    getAuthToken: () => (() => this._getAuthSessionState().getAuthToken()),
                    fetchAuthenticatedBlob: () => (async (resourcePathOrUrl, accept = 'image/*') => {
                        const resourceUrl = getAuthenticatedAssetPath().resolveAuthenticatedAssetUrl(
                            resourcePathOrUrl,
                            (assetPath) => {
                                const activeProfile = this._getServerListStore().getActiveServer?.() || null;
                                return `${createProfileServerUrl(activeProfile, 'authenticated asset URL')}${assetPath}`;
                            }
                        );
                        if (!resourceUrl) {
                            throw new Error('Failed to resolve authenticated resource URL');
                        }
                        const bearerToken = this._getAuthSessionState().getAuthToken();
                        if (!bearerToken) {
                            throw new Error('Authenticated blob request requires bearer token');
                        }
                        const response = await this._getBrowserRuntime().fetch(resourceUrl, {
                            method: 'GET',
                            credentials: 'omit',
                            cache: 'no-store',
                            headers: {
                                Accept: accept,
                                Authorization: `Bearer ${bearerToken}`
                            }
                        });
                        if (!response.ok) {
                            throw new Error(`HTTP ${response.status}`);
                        }
                        return await response.blob();
                    }),
                    getAuthenticatedAssetPath: () => getAuthenticatedAssetPath,
                    hostedWebClient: this._getElectronBridge()?.isWebClient === true ||
                        this._getElectronBridge()?.platform === 'web'
                }
            },
            {
                name: 'connectionSocketEngine',
                class: ConnectionSocketEngine,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    elements: {
                        $btnConnect: getById('btn_connect'),
                        $passwordChangeNotice: getById('passwordChangeNotice'),
                        $passwordChangeLink: getById('passwordChangeLink'),
                        $passwordChangeRetry: getById('passwordChangeRetry'),
                        $btnDisconnect: getById('btn_disconnect'),
                        $txtConnection: getById('connection_status'),
                        $fsPublish: getById('fs_publish')
                    },
                    connectionAuthOperations: () => this.getConnectionAuthOperations(),
                    socketIngressDispatcher: () => this._getManager('socketIngressDispatcher'),
                    clientId: this._getClientId(),
                    webSocketReadyStates,
                    getConnectionGeneration: () => (() => socketGateway.getState().connectionGeneration),
                    createWebSocket: () => ((serverUrl, protocols) => this._getBrowserRuntime().createWebSocket(serverUrl, protocols)),
                    fetch: () => ((input, init) => this._getBrowserRuntime().fetch(input, init)),
                    refreshRooms: () => refreshRoomsForAccountAccess,
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    activateChatTab: () => (async () => {
                        const tabManager = this._getManager('tabManager');
                        if (tabManager?.showChatView) {
                            await tabManager.showChatView();
                        }
                        const textTabButton = query('.subtab-button[data-subtab="textChat"]');
                        if (textTabButton && !textTabButton.classList.contains('active')) {
                            textTabButton.click();
                        }
                    }),
                    setGlobalSocketRefs: () => (() => {}),
                    clearGlobalSocketRefs: () => (() => {}),
                    retireSocketRequests: () => socketMessages.retireSocketRequests,
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getRealtimeSession: () => lifetime.getRealtimeSession,
                    getMultiRoomManager: () => (() => lifetime.multiRoom.getIfConstructed()),
                    getServerSidebarManager: () => {
                        const manager = this._getManager('serverSidebarManager');
                        return () => manager;
                    },
                    getChatUI: () => (() => this._getChatUI()),
                    resetRoomSessionState: () => {
                        const roomDirectoryManager = this._getManager('roomDirectoryManager');
                        const renderedRoomOwner = this._getManager('renderedRoomOwner');
                        if (!roomDirectoryManager || typeof roomDirectoryManager.resetDirectoryState !== 'function') {
                            throw new Error('Connection reset requires RoomUIManager.resetDirectoryState');
                        }
                        if (!renderedRoomOwner || typeof renderedRoomOwner.resetPresentationState !== 'function') {
                            throw new Error('Connection reset requires RenderedRoomOwner.resetPresentationState');
                        }
                        return () => {
                            roomDirectoryManager.resetDirectoryState({
                                source: 'client-v2-connection-reset',
                                connectionGeneration: socketGateway.getState().connectionGeneration
                            });
                            renderedRoomOwner.resetPresentationState();
                        };
                    },
                    getCurrentLocation: () => (() => getRuntimeLocation()),
                    getActiveServerProfile: () => (() => this._getServerListStore().getActiveServer?.() || null),
                    getNavigatorInfo: () => (() => this._getNavigatorInfo()),
                    getViewportSize: () => (() => getViewportSize()),
                    hasElectronBridge: () => (() => Boolean(
                        hasElectronCaptureBridge(this._getElectronBridge())
                    )),
                    showAlert: () => ((message) => this._getBrowserRuntime().showAlert(message)),
                    readMonotonicTimeMs: () => (() => this._getBrowserRuntime().readMonotonicTimeMs()),
                    scheduleTimeout: () => ((callback, delayMs) => this._getBrowserRuntime().scheduleTimeout(callback, delayMs)),
                    clearScheduledTimeout: () => ((handle) => this._getBrowserRuntime().clearScheduledTimeout(handle))
                }
            },
            {
                name: 'muteManager',
                class: MuteManager,
                dependencies: {
                    logger: this.logger,
                    elements: {
                        muteIconRoom: getById('muteIconRoom'),
                        roomMicStatus: getById('room_mic_status')
                    },
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    isExpectedPreconditionError: () => isExpectedPreconditionError
                }
            },
            {
                name: 'webcamControlManager',
                class: WebcamControlManager,
                initialize: true,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    persistStreamQualityPreferencePatch: () => ((patch) => {
                        return this.persistStreamQualityPreferencePatch(patch);
                    }),
                    elements: {
                        toggleButton: getById('btn_toggleCamera'),
                        status: getById('camera_status'),
                        deviceSelect: getById('cameraDeviceSelect'),
                        qualitySelect: getById('cameraQualitySelect')
                    },
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    showModalAlert: () => ((message, options) => this._getBrowserRuntime().showModalAlert(message, options))
                }
            },
            {
                name: 'pushToTalkManager',
                class: PushToTalkManager,
                initialize: true,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getMuteManager: () => (() => this._getManager('muteManager')),
                    isExpectedPreconditionError: () => isExpectedPreconditionError
                }
            },
            {
                name: 'sharedMicManager',
                class: SharedMicManager,
                dependencies: {
                    logger: this.logger,
                    getAudioDeviceManager: () => (() => this._getManager('audioDeviceManager')),
                    dispatchGlobalEvent: () => dispatchGlobalEvent,
                    getMicProcessingPipelineClass: () => (() => MicProcessingPipeline),
                    getMicProcessingConfigApi: () => (() => MicProcessingConfig),
                    getMicProcessingWorkletUrl: () => (() => resolveRuntimeAssetUrl(
                        '/client-js/audio/dtln-processor-worklet.js',
                        './js/audio/dtln-processor-worklet.js'
                    )),
                    loadMicProcessingWasmBinary: () => loadMicProcessingWasmBinary,
                    getAudioMonitoringWorkletUrl: () => (() => resolveRuntimeAssetUrl(
                        '/client-js/audio/audio-monitoring-processor.js',
                        './js/audio/audio-monitoring-processor.js'
                    ))
                }
            },
            {
                name: 'audioDeviceManager',
                class: AudioDeviceManager,
                initialize: true,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    elements: {
                        audioInputSelect: getById('audioInput'),
                        audioOutputSelect: getById('audioOutput')
                    },
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getSharedMicManager: () => (() => this._getManager('sharedMicManager')),
                    getSoundManager: () => (() => this._getClientV2NotificationDeliveryService()),
                    getSelectedAudioOutput: () => (() => getSelectedAudioOutputDeviceId()),
                    setSelectedAudioOutput: () => ((deviceId) => {
                        setSelectedAudioOutputDeviceId(deviceId);
                    }),
                    getScreenWatchRenderer: () => (() => lifetime.renderer.getIfConstructed()),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener
                }
            },
            {
                name: 'mseManager',
                class: 'MSEManager',
                dependencies: {
                    logger: this.logger,
                    elements: {
                        localVideo: getById('local_video')
                    }
                }
            },
            {
                name: 'captureControlManager',
                class: CaptureControlManager,
                dependencies: {
                    logger: this.logger,
                    elements: {
                        shareScreenBtn: getById('btn_shareScreen'),
                        togglePreviewBtn: getById('togglePreviewBtn'),
                        localVideo: getById('local_video')
                    },
                    createCaptureProviderLifecycleOwner: () => ((providerDependencies) => (
                        new CaptureProviderLifecycleOwner(providerDependencies)
                    )),
                    electronBridge: this._getElectronBridge(),
                    mseManager: () => this._getManager('mseManager'),
                    webSocketOpenState: webSocketReadyStates.open,
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getRealtimeSession: () => lifetime.getRealtimeSession,
                    getSocket: () => (() => this.getConnectionSocket()),
                    refreshRooms: () => (async (socket, clientId) => {
                        return await refreshRoomsForAccountAccess(socket, clientId);
                    }),
                    getCaptureSource: () => (() => this._getManager('captureSourceManager')?.getSelectedSource() || null),
                    createTelemetryCollector: () => ((socket) => new TelemetryCollector({
                        socket,
                        electronBridge: this._getElectronBridge(),
                        webSocketOpenState: webSocketReadyStates.open,
                        debugEnabled: false,
                        clientVersion: null
                    })),
                    mediaStreamStore: () => this._getCaptureRuntimeState(),
                    getScreenShareEncodingConfig: () => (() => screenShareEncodingConfigModule),
                    getFeatureFlags: () => (() => this._getScreenSharePolicyState().getFeatureFlags()),
                    getScreenSharePolicy: () => (() => this._getScreenSharePolicyState().getScreenSharePolicy()),
                    setScreenSharePolicy: () => ((policy) => {
                        this._getScreenSharePolicyState().setScreenSharePolicy(policy);
                    }),
                    refreshScreenSharePolicy: () => (async () => {
                        const socket = this.getConnectionSocket();
                        const response = await socketMessages.sendSocketMessage(socket, {
                            event: 'getScreenSharePolicy',
                            data: {}
                        }, {
                            owner: 'client-v2-capture-control'
                        });
                        const policy = response?.data && typeof response.data === 'object' ? response.data : null;
                        if (!policy) {
                            throw new Error('[ClientV2RuntimeManagers] getScreenSharePolicy returned no policy data');
                        }
                        this._getScreenSharePolicyState().setScreenSharePolicy(policy);
                        return policy;
                    }),
                    isHiddenVideoDiagnosticsEnabled: () => (() => {
                        return this._getScreenWatchPreferencesState().isHiddenVideoDiagnosticsEnabled();
                    }),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    dispatchGlobalEvent: () => dispatchGlobalEvent
                }
            },
            {
                name: 'logConfigManager',
                class: LogConfigManager,
                initialize: true,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    setLocalStorageItem: () => ((key, value) => this._setLocalStorageItem(key, value)),
                    elements: {
                        clientLogLevelSelect: getById('clientLogLevel'),
                        webrtcLogLevelSelect: getById('webrtcLogLevel'),
                        logOutput: getById('logOutput'),
                        backendLogSize: getById('backendLogSize'),
                        frontendLogSize: getById('frontendLogSize'),
                        captureLogSize: getById('captureLogSize'),
                        mediasoupLogSize: getById('mediasoupLogSize')
                    }
                }
            },
            {
                name: 'loopbackManager',
                class: LoopbackManager,
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    elements: {
                        testSoundButton: getById('testSoundButton'),
                        micLoopbackButton: getById('micLoopbackButton'),
                        audioLevelBar: getById('audioLevelBar'),
                        audioLevelValue: getById('audioLevelValue'),
                        appliedEC: getById('appliedEC'),
                        appliedNS: getById('appliedNS'),
                        appliedAGC: getById('appliedAGC'),
                        appliedSR: getById('appliedSR'),
                        appliedCh: getById('appliedCh'),
                        audioWarning: getById('audioWarning'),
                        micProcessingWarning: getById('micProcessingWarning'),
                    },
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    getAudioDeviceManager: () => (() => this._getManager('audioDeviceManager')),
                    getSharedMicManager: () => (() => this._getManager('sharedMicManager')),
                    getCurrentLocation: () => (() => getRuntimeLocation()),
                    getMicProcessingConfig: () => (() => {
                        const pm = this._getManager('preferencesManager');
                        if (pm?._collectMicProcessingPrefs) {
                            const prefs = pm._collectMicProcessingPrefs();
                            return {
                                enabled: prefs.mode !== 'raw',
                                mode: prefs.mode,
                                preset: prefs.preset,
                                advancedBlend: prefs.useAdvancedBlend ? prefs.advancedBlend : null,
                                inputGain: prefs.inputGain ?? 0,
                                outputVolume: prefs.outputVolume ?? 100
                            };
                        }
                        return null;
                    }),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null)
                }
            },
            {
                name: 'userVolumeManager',
                class: UserVolumeManager,
                reuseClientV2OwnedInstance: true,
                clientV2OwnerSource: CLIENT_V2_USER_VOLUME_MANAGER_SOURCE,
                clientV2OwnedInstance: this._getUserVolumeManager(),
                dependencies: {
                    logger: this.logger,
                    electron: this._getElectronBridge(),
                    getActiveServerProfileId: () => {
                        const active = this._getServerListStore().getActiveServer?.();
                        return active?.id || null;
                    }
                }
            },
            {
                name: 'contextMenuManager',
                class: ContextMenuManager,
                dependencies: {
                    logger: this.logger,
                    showAlert: () => ((message) => this._getBrowserRuntime().showAlert(message)),
                    getClientId: () => (() => this._getClientId()),
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getActiveServerProfileId: () => (() => this._getServerListStore().getActiveServer?.()?.id || null),
                    getUserVolumeManager: () => (() => this._getManager('userVolumeManager')),
                    getChatUI: () => (() => this._getChatUI()),
                    getSelection: () => (() => this._getBrowserRuntime().getSelection()),
                    getViewportSize: () => (() => getViewportSize()),
                    getMultiRoomManager: () => (() => lifetime.multiRoom.get()),
                    getScreenWatchRenderer: () => (() => lifetime.renderer.get()),
                    getScreenShareReceiveQuality: () => (() => {
                        return this._getScreenWatchPreferencesState().getScreenShareReceiveQuality();
                    }),
                    getScreenShareReceiveFps: () => (() => {
                        return this._getScreenWatchPreferencesState().getScreenShareReceiveFps();
                    }),
                    setScreenShareReceivePreference: () => ((preference) => {
                        return this.setScreenShareReceivePreference(preference);
                    }),
                    setPeerVolume: () => ((peerId, volume) => {
                        const activeVoiceSession = getActiveVoiceSession();
                        if (!activeVoiceSession?.audioConsumer?.setPeerVolume) {
                            throw new Error('ContextMenuManager dependency error: active voice session audio consumer is unavailable');
                        }
                        activeVoiceSession.audioConsumer.setPeerVolume(peerId, volume);
                    }),
                    electronBridge: this._getElectronBridge()
                }
            },
            {
                name: 'screenSharePopoutMenuController',
                class: ScreenSharePopoutMenuController,
                dependencies: {
                    logger: this.logger,
                    getScreenWatchRenderer: () => (() => lifetime.renderer.get()),
                    getMultiRoomManager: () => (() => lifetime.multiRoom.get()),
                    getScreenShareReceiveQuality: () => (() => {
                        return this._getScreenWatchPreferencesState().getScreenShareReceiveQuality();
                    }),
                    getScreenShareReceiveFps: () => (() => {
                        return this._getScreenWatchPreferencesState().getScreenShareReceiveFps();
                    }),
                    setScreenShareReceivePreference: () => ((preference) => {
                        return this.setScreenShareReceivePreference(preference);
                    }),
                    closePrimaryMenu: () => (() => this._getManager('contextMenuManager')._closeMenu())
                }
            },
            {
                name: 'screenShareModal',
                class: ScreenShareModal,
                dependencies: {
                    logger: this.logger,
                    captureProviderLifecycleOwner: () => {
                        const captureControlManager = this._getManager('captureControlManager');
                        return captureControlManager?.getCaptureProviderLifecycleOwner() || null;
                    },
                    electronBridge: this._getElectronBridge(),
                    persistStreamQualityPreferencePatch: () => ((patch) => {
                        return this.persistStreamQualityPreferencePatch(patch);
                    }),
                    addGlobalEventListener: () => addGlobalEventListener,
                    removeGlobalEventListener: () => removeGlobalEventListener,
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getRealtimeSession: () => lifetime.getRealtimeSession,
                    getScreenShareEncodingConfig: () => (() => screenShareEncodingConfigModule),
                    getScreenSharePolicy: () => (() => this._getScreenSharePolicyState().getScreenSharePolicy()),
                    setScreenSharePolicy: () => ((policy) => {
                        this._getScreenSharePolicyState().setScreenSharePolicy(policy);
                    }),
                    getFeatureFlags: () => (() => this._getScreenSharePolicyState().getFeatureFlags()),
                    setFeatureFlags: () => ((flags) => {
                        this._getScreenSharePolicyState().setFeatureFlags(flags);
                    }),
                    isScreenSharePublishGated: () => (() => isCapabilityGated('screen-share-publish-unsupported-web', this._getCapabilityGateState().getSnapshot()))
                }
            },
            // Chat UI is initialized by the Client V2 chat bootstrap.
            {
                name: 'mediasoupManager',
                class: 'MediasoupManager',
                dependencies: {
                    logger: this.logger,
                    socket: () => this.getConnectionSocket(),
                    clientId: this._getClientId()
                }
            },
            {
                name: 'deviceManager',
                class: 'DeviceManager',
                dependencies: {
                    logger: this.logger,
                    mediasoupManager: () => this._getManager('mediasoupManager')
                }
            },
            {
                name: 'callManager',
                class: CallManager,
                dependencies: {
                    getCurrentUserId: () => (() => this._getAuthSessionState().getCurrentUserId()),
                    logger: this.logger,
                    getSocket: () => (() => this.getConnectionSocket()),
                    webSocketOpenState: webSocketReadyStates.open,
                    getActiveVoiceSession: () => (() => lifetime.getRealtimeSession()?.getActiveVoiceSession() || null),
                    getRealtimeSession: () => lifetime.getRealtimeSession,
                    getSoundManager: () => (() => this._getClientV2NotificationDeliveryService()),
                    getBrowserNotificationManager: () => (() => this._getClientV2NotificationDeliveryService()),
                    getChatUI: () => (() => this._getChatUI()),
                    getAuthenticatedAssetPath: () => getAuthenticatedAssetPath,
                    getClientId: () => (() => this._getClientId()),
                    joinVoiceRoom: () => (async (socket, clientId, roomId, roomName, joinOptions = {}) => (
                        await joinVoiceRoom(socket, clientId, roomId, roomName, joinOptions)
                    )),
                    acceptConversationCallCommand: () => this._getClientV2AcceptConversationCallCommand(),
                    declineConversationCallCommand: () => this._getClientV2DeclineConversationCallCommand(),
                    leaveConversationCallCommand: () => this._getClientV2LeaveConversationCallCommand(),
                    dispatchGlobalEvent: () => dispatchGlobalEvent,
                    sendSocketRequest: () => ((socket, payload, options = {}) => socketMessages.sendSocketMessage(socket, payload, options))
                }
            }
        ];

        // Initialize core managers first
        for (const config of managerConfigs) {
            await this.initializeManager(config);
        }

        // Initialize optional managers
        for (const config of optionalManagers) {
            await this.initializeOptionalManager(config);
            if (config.name === 'mediaEncryptionManager') {
                lifetime.encryption.bind(this._getManager('mediaEncryptionManager'));
            }
        }

        const mediaEncryptionManager = lifetime.encryption.get();
        const socketIngressDispatcher = this._getManager('socketIngressDispatcher');
        const userVolumeManager = this._getManager('userVolumeManager');
        const sharedMicManager = this._getManager('sharedMicManager');
        const loopbackManager = this._getManager('loopbackManager');
        const peerUIManager = this._getManager('peerUIManager');
        const roomDirectoryManager = this._getManager('roomDirectoryManager');
        const renderedRoomOwner = this._getManager('renderedRoomOwner');
        const tabManager = this._getManager('tabManager');
        const muteManager = this.managers.get('muteManager') || null;
        const pushToTalkManager = this.managers.get('pushToTalkManager') || null;
        const captureProviderLifecycleOwner = this._getManager('captureControlManager')?.getCaptureProviderLifecycleOwner() || null;
        const connectionSocketEngine = this._getManager('connectionSocketEngine');
        const getConnectionSocket = () => connectionSocketEngine.getSocket();
        const authSessionState = this._getAuthSessionState();
        const serverListStore = this._getServerListStore();
        const screenSharePolicyState = this._getScreenSharePolicyState();
        const browserRuntime = this._getBrowserRuntime();
        const chatUI = this._getChatUI();
        const createRemoteStreamElement = this._createRemoteStreamElement;
        const selectedAudioOutputState = getSelectedAudioOutputState();
        if (typeof MultiRoomManager === 'function' && !getMediaMultiRoomManager()) {
            const multiRoomManager = attachMultiRoomManager(new MultiRoomManager(null, this.logger, {
                addWindowEventListener: addGlobalEventListener,
                removeWindowEventListener: removeGlobalEventListener,
                dispatchWindowEvent: dispatchGlobalEvent,
                createCustomEvent: (eventName, init) => this._createCustomEvent(eventName, init),
                createRemoteStreamElement: (label, producerId) => {
                    return createRemoteStreamElement(label, producerId);
                },
                getSelectedAudioOutput: () => selectedAudioOutputState.getDeviceId() || null,
                getMediaEncryptionManager: () => lifetime.encryption.get(),
                getMediaTransformController: () => lifetime.encryption.get().mediaTransformController,
                getConnectionSocket,
                getConnectionGeneration: () => socketGateway.getState().connectionGeneration,
                webSocketOpenState: webSocketReadyStates.open,
                isVerboseGhostConsumerLoggingEnabled: ({ activeVoiceSession }) => {
                    return activeVoiceSession?.options?.verboseGhostConsumerLogging === true;
                },
                requestSocket: (event, data, options) => socketGateway.request(event, data, { ...options, owner: 'client-v2-multi-room-manager' }),
                getServerMediaStatsOwner: () => lifetime.stats.get()
            }));
            this._multiRoomManager = multiRoomManager;
            lifetime.multiRoom.bind(multiRoomManager);

            this._activeVoiceSessionChangedHandler = (event) => {
                const activeVoiceSession = event?.detail?.activeVoiceSession || null;
                multiRoomManager.setActiveVoiceSession(activeVoiceSession);
            };
            addGlobalEventListener(
                'active-voice-session-changed',
                this._activeVoiceSessionChangedHandler
            );

            this._watchedProducerPausedStateChangedHandler = ({ producerId, producerPaused }) => {
                lifetime.renderer.get().setWatchedProducerPaused(producerId, producerPaused === true);
            };
            multiRoomManager.on(
                'watchedProducerPausedStateChanged',
                this._watchedProducerPausedStateChangedHandler
            );
        }

        if (typeof ServerMediaStatsOwner === 'function' && !getServerMediaStatsOwner()) {
            const serverMediaStatsOwner = attachServerMediaStatsOwner(new ServerMediaStatsOwner({
                logger: this.logger,
                getMultiRoomManager: () => lifetime.multiRoom.get(),
                getConnectionSocket,
                sendSocketRequest: async (socket, payload) => {
                    return await socketMessages.sendSocketMessage(socket, payload, {
                        owner: 'client-v2-server-media-stats-owner'
                    });
                },
                addWindowEventListener: addGlobalEventListener,
                removeWindowEventListener: removeGlobalEventListener
            }));
            this._serverMediaStatsOwner = serverMediaStatsOwner;
            lifetime.stats.bind(serverMediaStatsOwner);
        }

        this._e2eeIdentityReadyHandler = () => {
            this._requeueTextRoomMlsEnrollmentAfterIdentityReady();
            void executeAccountDeletionTasks();
        };
        addGlobalEventListener(E2EE_DEVICE_IDENTITY_READY_EVENT, this._e2eeIdentityReadyHandler);

        this._unsubscribeRoomAuthorityIngress = socketGateway.subscribeInboundEvents((envelope = {}) => {
            if (envelope.event === 'e2eeRoomLeafRemovalRequired') {
                try {
                    this._getManager('mlsGroupManager').requestRoomLeafRemoval(envelope.data.serverProfileId, envelope.data.roomId);
                } catch (error) {
                    this.logger?.client?.error?.('[ClientV2RuntimeManagers] Room leaf removal requirement handling failed', {
                        error: error?.message || String(error),
                        code: error?.code || null
                    });
                }
                return;
            }
            if (envelope.event !== 'e2eeRoomAuthorityHead') {
                return;
            }
            const head = envelope.data;
            try {
                const actor = this._getManager('mlsGroupManager').roomActor(head.serverProfileId, head.roomId);
                if (!actor) {
                    this.logger?.client?.debug?.('[ClientV2RuntimeManagers] Room authority head dropped before the E2EE identity is ready', {
                        roomIncarnationId: head.roomIncarnationId,
                        headRevision: head.serverAuthorityRevision
                    });
                    return;
                }
                actor.post({ type: 'Head', head });
            } catch (error) {
                this.logger?.client?.error?.('[ClientV2RuntimeManagers] Room authority head handling failed', {
                    roomId: head.roomId,
                    error: error?.message || String(error),
                    code: error?.code || null
                });
            }
        }, {
            owner: 'client-v2-runtime-room-authority-owner'
        });

        let observedConnection = null;
        const observeConnectionReadiness = (state) => {
            const connection = roomActorConnection(state);
            if (observedConnection?.connectionGeneration === connection.connectionGeneration
                && observedConnection.ready === connection.ready) {
                return;
            }
            observedConnection = connection;
            for (const managerName of ['mlsGroupManager', 'deviceIdentityManager']) {
                try {
                    this._getManager(managerName).observeConnectionChanged(connection);
                } catch (error) {
                    this.logger?.client?.error?.('[ClientV2RuntimeManagers] Connection readiness change handling failed', {
                        managerName,
                        connectionGeneration: connection.connectionGeneration,
                        error: error?.message || String(error),
                        code: error?.code || null
                    });
                }
            }
            if (connection.ready) prewarmInitialVoiceJoinPath(this._getRoomDirectoryState().getRoomsData());
        };

        this._e2eeIdentityReplacementBegunHandler = () => {
            const conversationCryptoManager = this._getManager('conversationCryptoManager');
            if (!conversationCryptoManager || typeof conversationCryptoManager.clearSessionState !== 'function') {
                throw new Error('[ClientV2RuntimeManagers] conversationCryptoManager.clearSessionState() is required');
            }
            conversationCryptoManager.clearSessionState();
            this._parkTextRoomMlsEnrollmentForIdentityReplacement('device-identity-replacement-begun');
        };
        addGlobalEventListener(
            E2EE_DEVICE_IDENTITY_REPLACEMENT_BEGUN_EVENT,
            this._e2eeIdentityReplacementBegunHandler
        );

        this._e2eeIdentityFailedHandler = (event) => {
            this._getManager('conversationCryptoManager').handleDeviceIdentityFailed(event.detail);
        };
        addGlobalEventListener(
            E2EE_DEVICE_IDENTITY_FAILED_EVENT,
            this._e2eeIdentityFailedHandler
        );

        this._e2eeScopeCustodyLostHandler = () => {
            this._parkTextRoomMlsEnrollmentForScopeCustodyLoss('device-identity-scope-custody-lost');
        };
        addGlobalEventListener(
            E2EE_DEVICE_IDENTITY_SCOPE_CUSTODY_LOST_EVENT,
            this._e2eeScopeCustodyLostHandler
        );

        if (typeof ScreenWatchRenderer === 'function' && !getScreenWatchRenderer()) {
            this._screenWatchRenderer = attachScreenWatchRenderer(new ScreenWatchRenderer({
                logger: this.logger,
                getSelectedAudioOutput: () => selectedAudioOutputState.getDeviceId() || null,
                captureWatchedVideoRtpProgressBaseline: (producerId, detail) => {
                    const multiRoomManager = lifetime.multiRoom.get();
                    if (!multiRoomManager) throw new Error('Screen watch RTP baseline owner is unavailable');
                    return multiRoomManager.captureWatchedVideoRtpProgressBaseline(producerId, detail);
                },
                onWatchdogProgress: (producerId, detail) => {
                    const screenWatchManager = lifetime.watch.get();
                    if (!screenWatchManager) throw new Error('Screen watch recovery owner is unavailable');
                    return screenWatchManager.observeWatchdogProgress(producerId, detail);
                },
                onRenderStalled: async (producerId, detail) => {
                    if (typeof detail?.assertOperationLease !== 'function') {
                        throw new Error('Screen watch stall recovery requires assertOperationLease');
                    }
                    const assertOperationLease = detail.assertOperationLease;
                    assertOperationLease('runtime-recovery-entry');
                    const multiRoomManager = lifetime.multiRoom.get();
                    if (!multiRoomManager || typeof multiRoomManager.recoverStalledWatchVideo !== 'function') {
                        throw new Error('Screen watch stall recovery owner is unavailable');
                    }
                    const recovery = await multiRoomManager.recoverStalledWatchVideo(
                        producerId,
                        {
                            ...detail,
                            assertOperationLease
                        }
                    );
                    assertOperationLease('runtime-recovery-complete');
                    return recovery;
                },
                onUnsafeFrameDimensions: (producerId) => {
                    const screenWatchManager = lifetime.watch.get();
                    if (!screenWatchManager || typeof screenWatchManager.stopWatchingScreenShare !== 'function') {
                        throw new Error('Screen watch manager is unavailable for unsafe frame teardown');
                    }
                    return screenWatchManager.stopWatchingScreenShare(producerId);
                },
                isWatchedProducerPaused: (producerId) => {
                    const multiRoomManager = lifetime.multiRoom.get();
                    return multiRoomManager?.getWatchedProducerState?.(producerId)?.producerPaused === true;
                },
                logWatchedVideoRtpDiagnostics: (producerId, context) => {
                    const multiRoomManager = lifetime.multiRoom.get();
                    if (!multiRoomManager || typeof multiRoomManager.logWatchedVideoRtpDiagnostics !== 'function') {
                        return null;
                    }
                    return multiRoomManager.logWatchedVideoRtpDiagnostics(producerId, context);
                },
                getDiagnosticEvidenceIdentity: (producerId) => {
                    const multiRoomManager = lifetime.multiRoom.get();
                    const state = multiRoomManager?.getWatchedProducerState?.(producerId) || null;
                    const consumerId = (state?.videoConsumerId) || null;
                    const mediaEncryptionManager = multiRoomManager?.getMediaEncryptionManager?.() || null;
                    const diagnostics = mediaEncryptionManager?.getDiagnostics?.() || null;
                    const attachments = Object.values(
                        diagnostics?.activeReceiverTransformsByAttachmentId || {}
                    ).filter((identity) => (
                        identity?.direction === 'recv' &&
                        identity?.kind === 'video' &&
                        String(identity?.consumerId || '') === String(consumerId || '')
                    ));
                    return {
                        watchId: (state?.ghostPeerId) || null,
                        watchSessionGeneration: Number.isSafeInteger(state?.watchSessionGeneration)
                            ? state.watchSessionGeneration
                            : null,
                        consumerId,
                        consumerGeneration: Number.isSafeInteger(state?.videoConsumerGeneration)
                            ? state.videoConsumerGeneration
                            : null,
                        attachmentId: attachments.length === 1
                            ? (attachments[0].attachmentId) || null
                            : null
                    };
                },
                createWorkerRenderManager: (logger) => {
                    if (typeof WorkerRenderManager !== 'function') {
                        return null;
                    }
                    const dependencies = getScreenWatchWorkerRenderingDependencies();
                    if (!WorkerRenderManager.isSupported(dependencies)) {
                        return null;
                    }
                    return new WorkerRenderManager(logger, dependencies);
                },
                getScreenShareReceiveRenderingMode: () => {
                    return this._getScreenWatchPreferencesState().getScreenShareReceiveRenderingMode();
                },
                getRuntimePlatform: () => {
                    return this._getElectronBridge()?.platform || '';
                }
            }));
            lifetime.renderer.bind(this._screenWatchRenderer);
        }

        if (typeof ScreenWatchManager === 'function' && !getScreenWatchManager()) {
            this._screenWatchManager = attachScreenWatchManager(new ScreenWatchManager({
                logger: this.logger,
                getConnectionGeneration: () => socketGateway.getState().connectionGeneration,
                captureConnectionLease: generation => socketGateway.captureConnectionLease(generation),
                getCurrentRoomId: () => lifetime.getRealtimeSession()?.getActiveVoiceSession()?.stateManager?.roomId || null,
                createRemoteStreamElement: (label, producerId) => {
                    return createRemoteStreamElement(label, producerId);
                },
                renderer: lifetime.renderer.get(),
                getMultiRoomManager: () => lifetime.multiRoom.get(),
                createCustomEvent: (eventName, init) => this._createCustomEvent(eventName, init),
                dispatchGlobalEvent
            }));
            lifetime.watch.bind(this._screenWatchManager);
        }

        this._roomRuntimeContext = attachRoomRuntimeContext({
            source: 'client-v2-room-runtime-context',
            logger: this.logger,
            getElectronBridge: () => this._getElectronBridge(),
            getConnectionSocket,
            getConnectionGeneration: () => socketGateway.getState().connectionGeneration,
            getClientId: () => this._getClientId(),
            getSocketIngressDispatcher: () => socketIngressDispatcher,
            getUserVolumeManager: () => userVolumeManager,
            getActiveServerProfileId: () => serverListStore.getActiveServer?.()?.id || null,
            getMediaEncryptionManager: () => mediaEncryptionManager,
            getMediaTransformController: () => mediaEncryptionManager.mediaTransformController,
            getSharedMicManager: () => sharedMicManager,
            getLoopbackManager: () => loopbackManager,
            getPeerUIManager: () => peerUIManager,
            getRoomDirectoryManager: () => roomDirectoryManager,
            getRenderedRoomOwner: () => renderedRoomOwner,
            getTabManager: () => tabManager,
            getChatUI: () => chatUI,
            getDiagnosticsPanel: () => browserRuntime.getDiagnosticsPanel(),
            getCaptureProviderLifecycleOwner: () => captureProviderLifecycleOwner,
            getMuteManager: () => muteManager,
            getPushToTalkManager: () => pushToTalkManager,
            getCurrentAuthenticatedUser: () => authSessionState.getCurrentUser(),
            getScreenSharePolicyState: () => screenSharePolicyState,
            getSelectedAudioOutputDeviceId: () => selectedAudioOutputState.getDeviceId(),
            createRemoteStreamElement,
            getRealtimeSession: lifetime.getRealtimeSession,
            bindRealtimeSession: lifetime.bindRealtimeSession,
            getMultiRoomManager: () => lifetime.multiRoom.get(),
            getScreenWatchManager: () => lifetime.watch.get(),
            dispatchGlobalEvent: (event) => {
                if (!event) {
                    throw new Error('[ClientV2RuntimeManagers] room runtime dispatch requires an event');
                }
                dispatchGlobalEvent(event);
            },
            addGlobalEventListener: (eventName, handler, optionsArg) => {
                addGlobalEventListener(eventName, handler, optionsArg);
            },
            removeGlobalEventListener: (eventName, handler, optionsArg) => {
                removeGlobalEventListener(eventName, handler, optionsArg);
            },
            createCustomEvent: (eventName, init) => this._createCustomEvent(eventName, init),
            isSocketOpen: (socket) => socket?.readyState === webSocketClass.OPEN
        });
        initializeRealtimeSessionOwner();

        DeviceManager.preloadBundle?.().catch((error) => {
            this.logger?.client?.error?.('[ClientV2RuntimeManagers] MediaSoup client bundle preload failed:', error);
        });

        const constructionGeneration = this._constructionGeneration;
        const prewarmInitialVoiceJoinPath = (rooms = []) => {
            if (!roomActorConnection(socketGateway.getState()).ready) return;
            const socket = this.getConnectionSocket();
            if (!socket || socket.readyState !== webSocketClass.OPEN) {
                return;
            }

            if (this._voiceJoinPathPrewarmCompletedSocket === socket) {
                return;
            }

            if (this._voiceJoinPathPrewarmSocket === socket && this._voiceJoinPathPrewarmPromise) {
                return;
            }

            const prewarmRoom = (Array.isArray(rooms) ? rooms : []).find((room) => {
                const roomType = String(room?.roomType || '').trim().toLowerCase();
                return roomType === 'voice';
            });

            const roomId = (prewarmRoom?.roomId || '');
            if (!roomId || typeof DeviceManager !== 'function' || typeof DeviceManager.prewarm !== 'function') {
                return;
            }

            const prewarmScope = socketGateway.captureConnectionLease(socketGateway.getState().connectionGeneration);
            const prewarmPromise = prewarmScope.run('initial-voice-prewarm', async scope => {
                    const response = await scope.wait('prewarm-capabilities', () => normalizeVoiceResponse(scope, socketMessages.sendSocketMessage(socket, {
                        event: 'getRtpCapabilities',
                        data: { roomId }
                    }, {
                        owner: 'client-v2-voice-prewarm'
                    }), socket, 'getRtpCapabilities', 'client-v2-voice-prewarm', { roomId }));
                    if (response.disposition) return response;
                    const routerRtpCapabilities = response?.data;
                    if (!routerRtpCapabilities || typeof routerRtpCapabilities !== 'object') {
                        return;
                    }

                    await scope.run('prewarm-device', current => DeviceManager.prewarm({
                        scope: current,
                        routerRtpCapabilities,
                        handlerName: null,
                        logger: this.logger
                    }));
                    if (constructionGeneration !== this._constructionGeneration) {
                        return;
                    }

                    if (
                        constructionGeneration === this._constructionGeneration &&
                        this._voiceJoinPathPrewarmSocket === socket
                    ) {
                        scope.commit('prewarm-complete', () => { this._voiceJoinPathPrewarmCompletedSocket = socket; });
                    }
                })
                .catch((error) => {
                    if (prewarmScope.isCancellation(error)) return;
                    if (constructionGeneration === this._constructionGeneration) {
                        this.logger?.client?.warn?.('[ClientV2RuntimeManagers] Initial voice join prewarm failed:', error);
                    }
                })
                .finally(() => {
                    if (prewarmScope.retired) return;
                    prewarmScope.commit('prewarm-promise-complete', () => {
                        if (this._voiceJoinPathPrewarmPromise === prewarmPromise) this._voiceJoinPathPrewarmPromise = null;
                    });
                });

            this._voiceJoinPathPrewarmSocket = socket;
            this._voiceJoinPathPrewarmPromise = prewarmPromise;
        };

        this._roomDirectoryManager = this._getManager('roomDirectoryManager');
        this._roomsLoadedHandler = ({ rooms }) => {
            prewarmInitialVoiceJoinPath(rooms);
        };
        this._roomDirectoryManager.on('roomsLoaded', this._roomsLoadedHandler);
        observeConnectionReadiness(socketGateway.getState());
        this._unsubscribeConnectionReadiness = socketGateway.subscribe(observeConnectionReadiness);

        console.log('[ClientV2RuntimeManagers] initializeManagers() completed');
    }

    _registerDraggableHandlers(makeDraggableAndResizable, teardownDraggableAndResizable) {
        if (typeof makeDraggableAndResizable !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DragDropManager did not provide makeDraggableAndResizable');
        }
        if (typeof teardownDraggableAndResizable !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DragDropManager did not provide teardownDraggableAndResizable');
        }
        this._makeDraggableAndResizable = makeDraggableAndResizable;
        this._teardownDraggableAndResizable = teardownDraggableAndResizable;
    }

    _registerRemoteStreamElementFactory(createRemoteStreamElement) {
        if (typeof createRemoteStreamElement !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] RemoteStreamManager did not provide createRemoteStreamElement');
        }
        this._createRemoteStreamElement = createRemoteStreamElement;
    }

    _makeRemoteStreamDraggable(element) {
        if (typeof this._makeDraggableAndResizable !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DragDropManager draggable handler is not registered');
        }
        this._makeDraggableAndResizable(element);
    }

    _teardownRemoteStreamDraggable(element) {
        if (typeof this._teardownDraggableAndResizable !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DragDropManager teardown handler is not registered');
        }
        this._teardownDraggableAndResizable(element);
    }

    _createRemoteStreamWrapper(label, producerId) {
        if (typeof this._createRemoteStreamElement !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] RemoteStreamManager createRemoteStreamElement handler is not registered');
        }
        return this._createRemoteStreamElement(label, producerId);
    }

    getAccountAccessMode() {
        return this._accountAccessMode;
    }

    async initializeManager(config) {
        try {
            console.log(`[ClientV2RuntimeManagers] Initializing ${config.name}...`);

            const existingInstance = config.reuseClientV2OwnedInstance === true
                ? config.clientV2OwnedInstance
                : null;
            if (config.reuseClientV2OwnedInstance === true && existingInstance) {
                if (existingInstance.source !== config.clientV2OwnerSource) {
                    throw new Error(`[ClientV2RuntimeManagers] Existing ${config.name} is not Client V2 owned`);
                }
                this._setRuntimeProperty(config.name, existingInstance);
                this.managers.set(config.name, existingInstance);
                this._externallyOwnedManagerNames.add(config.name);
                console.log(`[ClientV2RuntimeManagers] ${config.name} reused from Client V2 owner`);
                return;
            }

            const classDestroy = config.class?.prototype?.destroy;
            if (typeof classDestroy !== 'function' && typeof config.dispose !== 'function') {
                throw new Error(`[ClientV2RuntimeManagers] ${config.name} requires an explicit teardown contract before construction`);
            }

            // Resolve function dependencies
            const resolvedDeps = {};
            for (const [key, value] of Object.entries(config.dependencies)) {
                resolvedDeps[key] = typeof value === 'function' ? value() : value;
            }

            const instance = new config.class(resolvedDeps);
            const dispose = typeof config.dispose === 'function'
                ? () => config.dispose(instance)
                : () => instance.destroy();
            if (config.initialize === true) {
                if (typeof instance.initialize !== 'function') {
                    throw new Error(`[ClientV2RuntimeManagers] ${config.name}.initialize() is required`);
                }
                try {
                    await instance.initialize();
                } catch (error) {
                    try {
                        await dispose();
                    } catch (cleanupError) {
                        this._unpublishedManagerDisposers.set(config.name, { instance, dispose });
                        throw new AggregateError(
                            [error, cleanupError],
                            `[ClientV2RuntimeManagers] ${config.name} initialization and cleanup failed`
                        );
                    }
                    throw error;
                }
            }
            this._setRuntimeProperty(config.name, instance);
            this.managers.set(config.name, instance);
            this._managerDisposers.set(config.name, { instance, dispose });

            if (config.install === true) {
                if (typeof instance.install !== 'function') {
                    throw new Error(`[ClientV2RuntimeManagers] ${config.name}.install() is required`);
                }
                instance.install();
            }

            // Optional per-manager wiring (e.g., UI event listeners)
            if (config.install !== true && typeof instance.setupEventHandlers === 'function') {
                try {
                    instance.setupEventHandlers();
                } catch (e) {
                    throw new Error(`[ClientV2RuntimeManagers] ${config.name}.setupEventHandlers() failed`, { cause: e });
                }
            }

            console.log(`[ClientV2RuntimeManagers] ${config.name} initialized`);
        } catch (error) {
            console.error(`[ClientV2RuntimeManagers] Failed to initialize ${config.name}:`, error);
            throw error;
        }
    }

    async initializeOptionalManager(config) {
        const ManagerClass = typeof config.class === 'string'
            ? this._getRuntimeProperty(config.class)
            : config.class;
        const className = typeof config.class === 'string'
            ? config.class
            : (ManagerClass?.name || config.name);

        if (typeof ManagerClass === 'function') {
            config.class = ManagerClass;
            await this.initializeManager(config);
        } else {
            console.log(`[ClientV2RuntimeManagers] Optional manager ${className} not available, skipping`);
        }
    }
}

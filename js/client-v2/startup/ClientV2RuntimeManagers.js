import { isMediaOperationRefusal } from '../../../shared/mediaOperationRefusalContract.mjs';
import { createSessionRuntimeOwner } from '../services/createSessionRuntimeOwner.js';
import { createProfileServerUrl } from '../shared/sessionProfileContract.js';
import {
    STREAM_QUALITY_PREFERENCE_KEY,
    getScreenWatchPreferredLayers,
    mergeStreamQualityPreferences,
    normalizeStreamQualityPreferences
} from '../shared/streamQualityPreferences.js';
import {
    getActiveVoiceSession,
    getMultiRoomManager as getMediaMultiRoomManager,
    getScreenWatchManager
} from '../../mediasoup/mediaRuntimeManagers.js';
import {
    resolveRuntimeMultiRoomManager,
    resolveConnectionSocket,
    requireRuntimeManager,
    requireRuntimeManagerFunction,
    resolveActiveVoiceSessionFromChangeEvent,
    resolveActiveVoiceSessionRoomId,
    validateClientV2CaptureRuntimeState,
    validateClientV2AuthSessionState,
    validateClientV2ScreenSharePolicyState,
    validateClientV2CapabilityGateState,
    validateClientV2ScreenWatchPreferencesState,
    validateClientV2LogOutputConfigState,
    validateClientV2RoomDirectoryState,
    validateClientV2NotificationDeliveryService,
    validateClientV2UserVolumeManager,
    validateClientV2StartupOwnership,
    validateClientV2VoiceStateSelector,
    validateClientV2Command
} from './runtimeDependencyOwners.js';
import {
    normalizeClientV2ClientId,
    validateClientV2ChatUI,
    validateClientV2AppLogger,
    validateClientV2ElectronBridge,
    validateClientV2BrowserRuntime,
    validateClientV2ServerListStore
} from './runtimeInjectedDependencies.js';
import { TextRoomMlsEnrollment } from './textRoomMlsEnrollment.js';
import { RuntimeManagerConstruction } from './runtimeManagerConstruction.js';
import { RuntimeSessionSync } from './runtimeSessionSync.js';
import { RuntimeSoundEvents } from './runtimeSoundEvents.js';

const ROOM_MLS_REQUEST_RETIREMENT_ORDER = Object.freeze(['conversationCryptoManager', 'historyTransferManager', 'mlsGroupManager']);

class ClientV2RuntimeManagers {
    constructor() {
        this.initialized = false;
        this._destroyInFlight = null;
        this._streamQualityPreferenceWriteTail = Promise.resolve();
        this.logger = null;
        this.managers = new Map();
        this._elementCache = new Map();
        this._runtimeSessionSyncDestroyed = false;
        this._runtimeManagerConstructionDestroyed = false;
        this._runtimeSoundEventsDestroyed = false;
        this._selectorCache = new Map();
        this._serverListStore = null;
        this._clientId = null;
        this._chatUI = null;
        this._electronBridge = null;
        this._browserRuntime = null;
        this._captureRuntimeState = null;
        this._authSessionState = null;
        this._screenSharePolicyState = null;
        this._capabilityGateState = null;
        this._screenWatchPreferencesState = null;
        this._logOutputConfigState = null;
        this._roomDirectoryState = null;
        this._notificationDeliveryService = null;
        this._userVolumeManager = null;
        this._selectClientV2VoiceState = null;
        this._joinVoiceRoomCommand = null;
        this._leaveVoiceRoomCommand = null;
        this._acceptConversationCallCommand = null;
        this._declineConversationCallCommand = null;
        this._leaveConversationCallCommand = null;
        this._applyConversationCallTransition = null;
        this._joinTextRoom = null;
        this._selectServerProfileCommand = null;
        this._restorePersistedSessionCommand = null;
        this._loginCommand = null;
        this._verifyTwoFactorCommand = null;
        this._sendTwoFactorOtpCommand = null;
        this._enrollTwoFactorCommand = null;
        this._confirmTwoFactorEnrollmentCommand = null;
        this._disableTwoFactorCommand = null;
        this._ensureVerifiedSessionCommand = null;
        this._registerAccountCommand = null;
        this._completeDesktopSocialSessionCommand = null;
        this._logoutCommand = null;
        this._startupOwnership = null;
        this._retireRoomConversationProjection = null;
        this._textRoomMlsEnrollmentOwner = new TextRoomMlsEnrollment({
            getLogger: () => this.logger,
            getMlsGroupManager: () => this.getMLSGroupManager(),
            getDeviceIdentityManager: () => this.getDeviceIdentityManager(),
            retireRoomConversationState: ({ roomId }) => {
                const manager = this._getManager('conversationCryptoManager');
                if (typeof manager?.retireRoomStateForRuntimeReset !== 'function') {
                    throw new Error('[ClientV2RuntimeManagers] room conversation crypto retirement is required');
                }
                if (typeof this._retireRoomConversationProjection !== 'function') {
                    throw new Error('[ClientV2RuntimeManagers] room conversation projection retirement is required');
                }
                manager.retireRoomStateForRuntimeReset({ roomId });
                this._retireRoomConversationProjection({ roomId });
            },
            retireRoomConversationCryptoState: ({ roomId }) => {
                const manager = this._getManager('conversationCryptoManager');
                if (typeof manager?.retireRoomStateForRuntimeReset !== 'function') {
                    throw new Error('[ClientV2RuntimeManagers] room conversation crypto retirement is required');
                }
                manager.retireRoomStateForRuntimeReset({ roomId });
            },
            getBrowserRuntime: () => this._getBrowserRuntime(),
            addGlobalEventListener: (eventName, handler) => this._addGlobalEventListener(eventName, handler),
            removeGlobalEventListener: (eventName, handler) => this._removeGlobalEventListener(eventName, handler),
            dispatchGlobalEvent: (event) => this._dispatchGlobalEvent(event),
            createCustomEvent: (eventName, eventInit) => this._createCustomEvent(eventName, eventInit)
        });
        this._sessionRuntimeOwner = createSessionRuntimeOwner();
        this._runtimeSessionSyncOwner = new RuntimeSessionSync({
            getSessionRuntimeOwner: () => this._getSessionRuntimeOwner(),
            getConnectionSocketEngine: () => this._getConnectionSocketEngine(),
            getClientId: () => this._getClientId(),
            getAuthSessionPresentationOwner: () => this.getAuthSessionPresentationOwner(),
            getAuthSessionState: () => this._authSessionState,
            getRestorePersistedSessionCommand: () => this._getRestorePersistedSessionCommand(),
            getServerSidebarManager: () => this.getServerSidebarManager(),
            getServerListStoreOrNull: () => this._serverListStore,
            getBrowserRuntimeOrNull: () => this._browserRuntime,
            addGlobalEventListener: (eventName, handler) => this._addGlobalEventListener(eventName, handler),
            createProfileServerUrl
        });
        this._runtimeSoundEventsOwner = new RuntimeSoundEvents({
            getBrowserRuntime: () => this._getBrowserRuntime(),
            assertStartupOwnership: (ownerName) => this._assertClientV2StartupOwnership(ownerName),
            getNotificationDeliveryService: () => this._getClientV2NotificationDeliveryService(),
            getManager: (name) => this._getManager(name),
            getScreenWatchManager: () => this.getScreenWatchManager(),
            isDocumentFocused: () => this._isDocumentFocused(),
            addGlobalEventListener: (eventName, handler) => this._addGlobalEventListener(eventName, handler),
            removeGlobalEventListener: (eventName, handler) => this._removeGlobalEventListener(eventName, handler),
            getActiveVoiceSession,
            resolveActiveVoiceSessionFromChangeEvent,
            resolveActiveVoiceSessionRoomId
        });
        this._runtimeManagerConstructionOwner = new RuntimeManagerConstruction({
            managers: this.managers,
            getLocalStateSetAsideNotice: () => {
                if (!this._localStateSetAsideNotice) throw new Error('[ClientV2RuntimeManagers] localStateSetAsideNotice is required');
                return this._localStateSetAsideNotice;
            },
            getLogger: () => this.logger,
            getSessionRuntimeOwner: () => this._getSessionRuntimeOwner(),
            getUserVolumeManager: () => this._getUserVolumeManager(),
            getElementById: (id) => this._getElementById(id),
            querySelector: (selector) => this._querySelector(selector),
            getRuntimeLocation: () => this._getRuntimeLocation(),
            getBrowserRuntime: () => this._getBrowserRuntime(),
            getNavigatorInfo: () => this._getNavigatorInfo(),
            getViewportSize: () => this._getViewportSize(),
            createCustomEvent: (eventName, init) => this._createCustomEvent(eventName, init),
            dispatchGlobalEvent: (event) => this._dispatchGlobalEvent(event),
            addGlobalEventListener: (eventName, handler, optionsArg) => (
                this._addGlobalEventListener(eventName, handler, optionsArg)
            ),
            removeGlobalEventListener: (eventName, handler, optionsArg) => (
                this._removeGlobalEventListener(eventName, handler, optionsArg)
            ),
            getLocalStorageItem: (key) => this._getLocalStorageItem(key),
            setLocalStorageItem: (key, value) => this._setLocalStorageItem(key, value),
            removeLocalStorageItem: (key) => this._removeLocalStorageItem(key),
            getElectronBridge: () => this._getElectronBridge(),
            getAppLogger: () => this._getAppLogger(),
            getChatUI: () => this._getChatUI(),
            getServerListStore: () => this._getServerListStore(),
            getCaptureRuntimeState: () => this._getCaptureRuntimeState(),
            getAuthSessionState: () => this._getAuthSessionState(),
            getScreenSharePolicyState: () => this._getScreenSharePolicyState(),
            getCapabilityGateState: () => this._getCapabilityGateState(),
            getScreenWatchPreferencesState: () => this._getScreenWatchPreferencesState(),
            getLogOutputConfigState: () => this._getLogOutputConfigState(),
            getRoomDirectoryState: () => this._getRoomDirectoryState(),
            getNotificationDeliveryService: () => this._getClientV2NotificationDeliveryService(),
            getManager: (name) => this._getManager(name),
            getConnectionSocket: () => this.getConnectionSocket(),
            getConnectionSocketEngine: () => this._getConnectionSocketEngine(),
            getConnectionAuthOperations: () => this.getConnectionAuthOperations(),
            getSessionSocketConnectionOperations: () => this.getSessionSocketConnectionOperations(),
            getSettingsPanelManager: () => this.getSettingsPanelManager(),
            setClientId: (clientId) => this._setClientId(clientId),
            getClientId: () => this._getClientId(),
            setScreenShareReceivePreference: (preference) => this.setScreenShareReceivePreference(preference),
            persistStreamQualityPreferencePatch: (patch) => this.persistStreamQualityPreferencePatch(patch),
            getLoginCommand: () => this._getLoginCommand(),
            getRestorePersistedSessionCommand: () => this._getRestorePersistedSessionCommand(),
            getVerifyTwoFactorCommand: () => this._getVerifyTwoFactorCommand(),
            getSendTwoFactorOtpCommand: () => this._getSendTwoFactorOtpCommand(),
            getEnrollTwoFactorCommand: () => this._getEnrollTwoFactorCommand(),
            getConfirmTwoFactorEnrollmentCommand: () => this._getConfirmTwoFactorEnrollmentCommand(),
            getDisableTwoFactorCommand: () => this._getDisableTwoFactorCommand(),
            getEnsureVerifiedSessionCommand: () => this._getEnsureVerifiedSessionCommand(),
            getRegisterAccountCommand: () => this._getRegisterAccountCommand(),
            getCompleteDesktopSocialSessionCommand: () => this._getCompleteDesktopSocialSessionCommand(),
            getLogoutCommand: () => this._getLogoutCommand(),
            getSelectServerProfileCommand: () => this._getSelectServerProfileCommand(),
            getVoiceStateSelector: () => this._getClientV2VoiceStateSelector(),
            getJoinVoiceRoomCommand: () => this._getClientV2JoinVoiceRoomCommand(),
            getLeaveVoiceRoomCommand: () => this._getClientV2LeaveVoiceRoomCommand(),
            getJoinTextRoom: () => this._getClientV2JoinTextRoom(),
            getOutboxExecutionReadiness: () => this._ensureOutboxExecutionReady,
            getAcceptConversationCallCommand: () => this._getClientV2AcceptConversationCallCommand(),
            getDeclineConversationCallCommand: () => this._getClientV2DeclineConversationCallCommand(),
            getLeaveConversationCallCommand: () => this._getClientV2LeaveConversationCallCommand(),
            getApplyConversationCallTransition: () => this._getApplyConversationCallTransition(),
            queueTextRoomMlsEnrollment: (rooms, clientId, source) => (
                this.queueTextRoomMlsEnrollment(rooms, clientId, source)
            ),
            resetTextRoomMlsEnrollmentAfterAccessLoss: (loss) => (
                this.resetTextRoomMlsEnrollmentAfterAccessLoss(loss)
            ),
            requeueTextRoomMlsEnrollmentAfterIdentityReady: () => (
                this._requeueTextRoomMlsEnrollmentAfterIdentityReady()
            ),
            getTextRoomMlsRoomResetOwner: () => this._textRoomMlsEnrollmentOwner.roomResetOwner,
            parkTextRoomMlsEnrollmentForIdentityReplacement: (reason) => (
                this._parkTextRoomMlsEnrollmentForIdentityReplacement(reason)
            ),
            parkTextRoomMlsEnrollmentForScopeCustodyLoss: (reason) => (
                this._parkTextRoomMlsEnrollmentForScopeCustodyLoss(reason)
            )
        });
        this._globalErrorHandlersAttached = false;
        this._unhandledRejectionHandler = null;
        this._globalErrorHandler = null;

        console.log('[ClientV2RuntimeManagers] Initialized');
    }

    attachLocalStateSetAsideNotice(localStateSetAsideNotice) {
        if (typeof localStateSetAsideNotice?.publish !== 'function') throw new Error('[ClientV2RuntimeManagers] localStateSetAsideNotice is required');
        this._localStateSetAsideNotice = localStateSetAsideNotice;
    }

    /**
     * Initialize all application modules and managers
     * @param {Object} preferences - User preferences from database
     */
    async initialize(preferences = {}, runtimeDependencies = {}) {
        if (this.initialized) {
            console.warn('[ClientV2RuntimeManagers] Already initialized');
            return true;
        }

        if (this.managers.size > 0) {
            throw new Error('[ClientV2RuntimeManagers] Cannot initialize while cleanup stages remain incomplete');
        }
        this._runtimeSessionSyncDestroyed = false;
        this._runtimeManagerConstructionDestroyed = false;
        this._runtimeSoundEventsDestroyed = false;

        console.log('[ClientV2RuntimeManagers] Starting initialization with preferences:', {
            hasServerProfiles: !!preferences.multiServerProfiles
        });

        try {
            this._attachAppLogger(runtimeDependencies.appLogger);
            this._attachElectronBridge(runtimeDependencies.electronBridge);
            this._attachBrowserRuntime(runtimeDependencies.browserRuntime);
            this.attachClientId(runtimeDependencies.clientId);
            this._attachChatUI(runtimeDependencies.chatUI);
            this._attachServerListStore(runtimeDependencies.serverListStore);
            this._attachUserVolumeManager(runtimeDependencies.userVolumeManager);
            this._attachKernelOwnedDependencies(runtimeDependencies);
            this._attachStartupOwnership(runtimeDependencies.startupOwnership);
            this._attachGlobalErrorHandlers();

            // Generate client ID
            this.generateClientId();

            // Populate server/port inputs
            await this.populateServerInputs(preferences);

            // Initialize core managers
            await this.initializeManagers();
            console.log('[ClientV2RuntimeManagers] All managers initialized, setting up preferences...');

            // Set up preferences
            await this.setupPreferences(preferences);

            this.initialized = true;
            console.log('[ClientV2RuntimeManagers] Initialization complete');
            return true;

        } catch (error) {
            console.error('[ClientV2RuntimeManagers] Initialization failed:', error);
            try {
                await this.destroy();
            } catch (cleanupError) {
                throw new AggregateError(
                    [error, cleanupError],
                    '[ClientV2RuntimeManagers] Initialization and rollback failed'
                );
            }
            throw error;
        }
    }

    /**
     * Generate a unique client ID
     */
    generateClientId() {
        const clientId = this._getClientId();
        console.log('[ClientV2RuntimeManagers] Reused Client V2 clientId:', clientId);
    }

    /**
     * Populate server and port input fields
     */
    async populateServerInputs(preferences) {
        if (!preferences?.multiServerProfiles) {
            throw new Error('[ClientV2RuntimeManagers] Canonical multiServerProfiles preference is required');
        }

        const multiServerProfilesEnabled = true;
        const store = this._getServerListStore();
        store.load(preferences);
        console.log('[ClientV2RuntimeManagers] Reused Client V2 ServerListStore', {
            featureEnabled: multiServerProfilesEnabled,
            serverCount: store.getServers().length
        });
    }

    /**
     * Initialize all application managers
     */
    async initializeManagers() {
        return await this._runtimeManagerConstructionOwner.initializeManagers();
    }

    _getElementById(id) {
        if (!this._elementCache.has(id)) {
            this._elementCache.set(id, this._getDocumentElementById(id));
        }

        return this._elementCache.get(id) || null;
    }

    _querySelector(selector) {
        if (!this._selectorCache.has(selector)) {
            this._selectorCache.set(selector, this._queryDocumentSelector(selector));
        }

        return this._selectorCache.get(selector) || null;
    }





    _getManager(name) {
        if (typeof name !== 'string' || !name) {
            throw new Error('[ClientV2RuntimeManagers] Manager lookup requires a non-empty name');
        }
        return this.managers.get(name) || null;
    }

    _getSessionRuntimeOwner() {
        if (!this._sessionRuntimeOwner || this._sessionRuntimeOwner.source !== 'client-v2-session-runtime-owner') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 session runtime owner is required');
        }
        return this._sessionRuntimeOwner;
    }

    _getConnectionSocketEngine() {
        return this._getManager('connectionSocketEngine');
    }

    getAuthSessionPresentationOwner() {
        return this._getManager('authSessionPresentationOwner');
    }

    getAuthProfileOwner() {
        return this._getManager('authProfileOwner');
    }

    getRoomDirectoryManager() {
        return this._getManager('roomDirectoryManager');
    }

    getRenderedRoomOwner() {
        return this._getManager('renderedRoomOwner');
    }

    getSocketIngressDispatcher() {
        return this._getManager('socketIngressDispatcher');
    }

    getConversationCryptoManager() {
        return this._getManager('conversationCryptoManager');
    }

    getDeviceIdentityManager() {
        return this._getManager('deviceIdentityManager');
    }

    getDeviceLinkingManager() {
        return this._getManager('deviceLinkingManager');
    }

    getSettingsPanelManager() {
        return this._getManager('settingsPanelManager');
    }

    getWebcamControlManager() {
        return this._getManager('webcamControlManager');
    }

    getHistoryTransferManager() {
        return this._getManager('historyTransferManager');
    }

    getRecoveryBackupManager() {
        return this._getManager('recoveryBackupManager');
    }

    getRecoverySecurityPanel() {
        return this._getManager('recoverySecurityPanel');
    }

    getMLSGroupManager() {
        return this._getManager('mlsGroupManager');
    }

    queueTextRoomMlsEnrollment(rooms, clientId, source = 'room-list') {
        return this._textRoomMlsEnrollmentOwner.queueTextRoomMlsEnrollment(rooms, clientId, source);
    }

    cancelTextRoomMlsEnrollment(reason) {
        return this._textRoomMlsEnrollmentOwner.cancelTextRoomMlsEnrollment(reason);
    }

    async ensureTextRoomMlsReadyForForeground(roomId, reason = 'foreground-text-room-mls-enrollment') {
        const admissionRefusal = () => this.getDeviceIdentityManager().sendAdmissionRefusal();
        const refused = admissionRefusal();
        if (refused) return refused;
        const result = await this._textRoomMlsEnrollmentOwner.ensureTextRoomMlsReadyForForeground(roomId, reason);
        return result.outcome === 'refused' ? admissionRefusal() ?? result : result;
    }

    getTextRoomMlsEnrollmentDiagnostics() {
        return this._textRoomMlsEnrollmentOwner.getTextRoomMlsEnrollmentDiagnostics();
    }

    getAccountAccessMode() {
        return this._runtimeManagerConstructionOwner.getAccountAccessMode();
    }

    resetTextRoomMlsEnrollmentAfterAccessLoss(loss = {}) {
        return this._textRoomMlsEnrollmentOwner.resetTextRoomMlsEnrollmentAfterAccessLoss(loss);
    }

    _requeueTextRoomMlsEnrollmentAfterIdentityReady() {
        return this._textRoomMlsEnrollmentOwner._requeueTextRoomMlsEnrollmentAfterIdentityReady();
    }

    _parkTextRoomMlsEnrollmentForIdentityReplacement(reason) {
        return this._textRoomMlsEnrollmentOwner._parkTextRoomMlsEnrollmentForIdentityReplacement(reason);
    }

    _parkTextRoomMlsEnrollmentForScopeCustodyLoss(reason) {
        return this._textRoomMlsEnrollmentOwner._parkTextRoomMlsEnrollmentForScopeCustodyLoss(reason);
    }

    getMediaEncryptionManager() {
        return this._getManager('mediaEncryptionManager');
    }

    getMediaTransformController() {
        const mediaEncryptionManager = this._getManager('mediaEncryptionManager');
        if (!mediaEncryptionManager?.mediaTransformController) {
            throw new Error('[ClientV2RuntimeManagers] MediaTransformController is unavailable');
        }
        return mediaEncryptionManager.mediaTransformController;
    }

    getChatUI() {
        return this._chatUI || null;
    }

    getServerSidebarManager() {
        return this._getManager('serverSidebarManager');
    }

    getCallManager() {
        return this._getManager('callManager');
    }

    getCaptureControlManager() {
        return this._getManager('captureControlManager');
    }

    getCaptureProviderLifecycleOwner() {
        const captureControlManager = this.getCaptureControlManager();
        if (!captureControlManager) {
            return null;
        }
        if (typeof captureControlManager.getCaptureProviderLifecycleOwner !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] CaptureControlManager requires getCaptureProviderLifecycleOwner()');
        }
        return captureControlManager.getCaptureProviderLifecycleOwner();
    }

    getAudioDeviceManager() {
        return this._getManager('audioDeviceManager');
    }

    getPreferencesManager() {
        return this._getManager('preferencesManager');
    }

    getSharedMicManager() {
        return this._getManager('sharedMicManager');
    }

    getLoopbackManager() {
        return this._getManager('loopbackManager');
    }

    getScreenWatchManager() {
        return getScreenWatchManager();
    }

    getMultiRoomManager() {
        return getMediaMultiRoomManager();
    }

    getRealtimeSession() {
        return this._runtimeManagerConstructionOwner.getRealtimeSession();
    }

    getConnectionSocket() {
        return resolveConnectionSocket(this._getManager('connectionSocketEngine'));
    }


    getConnectionAuthOperations() {
        return this._runtimeSessionSyncOwner.getConnectionAuthOperations();
    }



    getSessionSocketConnectionOperations() {
        return this._runtimeSessionSyncOwner.getSessionSocketConnectionOperations();
    }

    getSessionSocketServerSidebarOperations() {
        return this._runtimeSessionSyncOwner.getSessionSocketServerSidebarOperations();
    }

    getSessionRuntimeSnapshot(options = {}) {
        return this._runtimeSessionSyncOwner.getSessionRuntimeSnapshot(options);
    }

    attachSessionRuntimeObservers(options = {}) {
        return this._runtimeSessionSyncOwner.attachSessionRuntimeObservers(options);
    }

    attachClientId(clientId) {
        const normalizedClientId = normalizeClientV2ClientId(clientId);
        if (this._clientId && this._clientId !== normalizedClientId) {
            throw new Error('[ClientV2RuntimeManagers] Cannot replace the startup-owned clientId');
        }
        this._clientId = normalizedClientId;
    }

    _setClientId(clientId) {
        this._clientId = normalizeClientV2ClientId(clientId);
    }

    _getClientId() {
        if (!this._clientId) {
            throw new Error('[ClientV2RuntimeManagers] Client V2-owned clientId dependency is not attached');
        }
        return this._clientId;
    }

    _attachChatUI(chatUI) {
        this._chatUI = validateClientV2ChatUI(chatUI);
    }

    _getChatUI() {
        if (!this._chatUI) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 chatUI dependency is not attached');
        }
        return this._chatUI;
    }

    _attachAppLogger(appLogger) {
        this.logger = validateClientV2AppLogger(appLogger);
    }

    _getAppLogger() {
        if (!this.logger) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 appLogger dependency is not attached');
        }
        return this.logger;
    }

    _attachElectronBridge(electronBridge) {
        this._electronBridge = validateClientV2ElectronBridge(electronBridge);
    }

    _getElectronBridge() {
        if (!this._electronBridge) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 electronBridge dependency is not attached');
        }
        return this._electronBridge;
    }

    _attachBrowserRuntime(browserRuntime) {
        this._browserRuntime = validateClientV2BrowserRuntime(browserRuntime);
    }

    _getBrowserRuntime() {
        if (!this._browserRuntime) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 browserRuntime dependency is not attached');
        }
        return this._browserRuntime;
    }

    _getRuntimeLocation() {
        return this._getBrowserRuntime().getLocation();
    }

    _getNavigatorInfo() {
        return this._getBrowserRuntime().getNavigatorInfo();
    }

    _dispatchGlobalEvent(event) {
        if (!event) {
            return;
        }
        this._getBrowserRuntime().dispatchEvent(event);
    }

    _addGlobalEventListener(eventName, handler, optionsArg) {
        this._getBrowserRuntime().addEventListener(eventName, handler, optionsArg);
    }

    _removeGlobalEventListener(eventName, handler, optionsArg) {
        this._getBrowserRuntime().removeEventListener(eventName, handler, optionsArg);
    }

    _getViewportSize() {
        return this._getBrowserRuntime().getViewportSize();
    }

    _getRuntimeProperty(name) {
        return this._getBrowserRuntime().getRuntimeProperty(name);
    }

    _setRuntimeProperty(name, value) {
        return this._getBrowserRuntime().setRuntimeProperty(name, value);
    }

    _deleteRuntimeProperty(name) {
        return this._getBrowserRuntime().deleteRuntimeProperty(name);
    }

    _isDocumentFocused() {
        return this._getBrowserRuntime().isDocumentFocused();
    }

    _getDocumentElementById(id) {
        return this._getBrowserRuntime().getElementById(id);
    }

    _queryDocumentSelector(selector) {
        return this._getBrowserRuntime().querySelector(selector);
    }

    _getWorkerClass() {
        return this._getBrowserRuntime().getWorkerClass();
    }

    _getMediaStreamTrackProcessorClass() {
        return this._getBrowserRuntime().getMediaStreamTrackProcessorClass();
    }

    _getHTMLCanvasElementClass() {
        return this._getBrowserRuntime().getHTMLCanvasElementClass();
    }

    _getOffscreenCanvasClass() {
        return this._getBrowserRuntime().getOffscreenCanvasClass();
    }

    _setLocalStorageItem(key, value) {
        this._getBrowserRuntime().setLocalStorageItem(key, value);
    }

    _getLocalStorageItem(key) {
        return this._getBrowserRuntime().getLocalStorageItem(key);
    }

    _removeLocalStorageItem(key) {
        this._getBrowserRuntime().removeLocalStorageItem(key);
    }

    _createCustomEvent(eventName, init) {
        return this._getBrowserRuntime().createCustomEvent(eventName, init);
    }

    _attachGlobalErrorHandlers() {
        if (this._globalErrorHandlersAttached) {
            return;
        }
        this._unhandledRejectionHandler = (event) => {
            console.error('[Global] Unhandled Promise Rejection:', event.reason);
            this._getAppLogger().client.error('Unhandled Promise Rejection', {
                reason: event.reason?.message || String(event.reason),
                stack: event.reason?.stack
            });
        };
        this._globalErrorHandler = (event) => {
            console.error('[Global] Uncaught Error:', event.error || event.message);
            this._getAppLogger().client.error('Uncaught Error', {
                message: event.error?.message || event.message,
                filename: event.filename,
                lineno: event.lineno,
                colno: event.colno,
                stack: event.error?.stack
            });
        };
        this._addGlobalEventListener('unhandledrejection', this._unhandledRejectionHandler);
        this._addGlobalEventListener('error', this._globalErrorHandler);
        this._globalErrorHandlersAttached = true;
    }

    _attachServerListStore(serverListStore) {
        this._serverListStore = validateClientV2ServerListStore(serverListStore);
    }

    _getServerListStore() {
        if (!this._serverListStore) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 serverListStore dependency is not attached');
        }
        return this._serverListStore;
    }

    _attachUserVolumeManager(userVolumeManager) {
        this._userVolumeManager = validateClientV2UserVolumeManager(userVolumeManager);
    }

    _getUserVolumeManager() {
        if (!this._userVolumeManager) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 userVolumeManager dependency is not attached');
        }
        return this._userVolumeManager;
    }

    _attachKernelOwnedDependencies(runtimeDependencies) {
        this._captureRuntimeState = validateClientV2CaptureRuntimeState(runtimeDependencies.captureRuntimeState);
        this._authSessionState = validateClientV2AuthSessionState(runtimeDependencies.authSessionState);
        this._screenSharePolicyState = validateClientV2ScreenSharePolicyState(runtimeDependencies.screenSharePolicyState);
        this._capabilityGateState = validateClientV2CapabilityGateState(runtimeDependencies.capabilityGateState);
        this._screenWatchPreferencesState = validateClientV2ScreenWatchPreferencesState(runtimeDependencies.screenWatchPreferencesState);
        this._logOutputConfigState = validateClientV2LogOutputConfigState(runtimeDependencies.logOutputConfigState);
        this._roomDirectoryState = validateClientV2RoomDirectoryState(runtimeDependencies.roomDirectoryState);
        this._notificationDeliveryService = validateClientV2NotificationDeliveryService(runtimeDependencies.notificationDeliveryService);
        this._selectClientV2VoiceState = validateClientV2VoiceStateSelector(runtimeDependencies.getClientV2VoiceState);
        this._joinVoiceRoomCommand = validateClientV2Command(runtimeDependencies.joinVoiceRoomCommand, 'joinVoiceRoom');
        this._leaveVoiceRoomCommand = validateClientV2Command(runtimeDependencies.leaveVoiceRoomCommand, 'leaveVoiceRoom');
        this._acceptConversationCallCommand = validateClientV2Command(runtimeDependencies.acceptConversationCallCommand, 'acceptConversationCall');
        this._declineConversationCallCommand = validateClientV2Command(runtimeDependencies.declineConversationCallCommand, 'declineConversationCall');
        this._leaveConversationCallCommand = validateClientV2Command(runtimeDependencies.leaveConversationCallCommand, 'leaveConversationCall');
        this._applyConversationCallTransition = validateClientV2Command(
            runtimeDependencies.applyConversationCallTransition,
            'applyConversationCallTransition'
        );
        this._joinTextRoom = validateClientV2Command(runtimeDependencies.joinTextRoom, 'joinTextRoom');
        this._ensureOutboxExecutionReady = validateClientV2Command(runtimeDependencies.ensureOutboxExecutionReady, 'ensureOutboxExecutionReady');
        this._retireRoomConversationProjection = validateClientV2Command(
            runtimeDependencies.retireRoomConversationState,
            'retireRoomConversationState'
        );
        this._selectServerProfileCommand = validateClientV2Command(runtimeDependencies.selectServerProfileCommand, 'selectServerProfile');
        this._restorePersistedSessionCommand = validateClientV2Command(runtimeDependencies.restorePersistedSessionCommand, 'restorePersistedSession');
        this._loginCommand = validateClientV2Command(runtimeDependencies.loginCommand, 'login');
        this._verifyTwoFactorCommand = validateClientV2Command(runtimeDependencies.verifyTwoFactorCommand, 'verifyTwoFactor');
        this._sendTwoFactorOtpCommand = validateClientV2Command(runtimeDependencies.sendTwoFactorOtpCommand, 'sendTwoFactorOtp');
        this._enrollTwoFactorCommand = validateClientV2Command(runtimeDependencies.enrollTwoFactorCommand, 'enrollTwoFactor');
        this._confirmTwoFactorEnrollmentCommand = validateClientV2Command(runtimeDependencies.confirmTwoFactorEnrollmentCommand, 'confirmTwoFactorEnrollment');
        this._disableTwoFactorCommand = validateClientV2Command(runtimeDependencies.disableTwoFactorCommand, 'disableTwoFactor');
        this._ensureVerifiedSessionCommand = validateClientV2Command(runtimeDependencies.ensureVerifiedSessionCommand, 'ensureVerifiedSession');
        this._registerAccountCommand = validateClientV2Command(runtimeDependencies.registerAccountCommand, 'registerAccount');
        this._completeDesktopSocialSessionCommand = validateClientV2Command(runtimeDependencies.completeDesktopSocialSessionCommand, 'completeDesktopSocialSession');
        this._logoutCommand = validateClientV2Command(runtimeDependencies.logoutCommand, 'logout');
    }

    _getCaptureRuntimeState() {
        if (!this._captureRuntimeState) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 capture runtime state dependency is not attached');
        }
        return this._captureRuntimeState;
    }

    _getAuthSessionState() {
        if (!this._authSessionState) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 auth session state dependency is not attached');
        }
        return this._authSessionState;
    }

    _getSelectServerProfileCommand() {
        if (typeof this._selectServerProfileCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 selectServerProfile command is not attached');
        }
        return this._selectServerProfileCommand;
    }

    _getRestorePersistedSessionCommand() {
        if (typeof this._restorePersistedSessionCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 restorePersistedSession command is not attached');
        }
        return this._restorePersistedSessionCommand;
    }

    _getLoginCommand() {
        if (typeof this._loginCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 login command is not attached');
        }
        return this._loginCommand;
    }

    _getVerifyTwoFactorCommand() {
        if (typeof this._verifyTwoFactorCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 verifyTwoFactor command is not attached');
        }
        return this._verifyTwoFactorCommand;
    }

    _getSendTwoFactorOtpCommand() {
        if (typeof this._sendTwoFactorOtpCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 sendTwoFactorOtp command is not attached');
        }
        return this._sendTwoFactorOtpCommand;
    }

    _getEnrollTwoFactorCommand() {
        if (typeof this._enrollTwoFactorCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 enrollTwoFactor command is not attached');
        }
        return this._enrollTwoFactorCommand;
    }

    _getConfirmTwoFactorEnrollmentCommand() {
        if (typeof this._confirmTwoFactorEnrollmentCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 confirmTwoFactorEnrollment command is not attached');
        }
        return this._confirmTwoFactorEnrollmentCommand;
    }

    _getDisableTwoFactorCommand() {
        if (typeof this._disableTwoFactorCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 disableTwoFactor command is not attached');
        }
        return this._disableTwoFactorCommand;
    }

    _getEnsureVerifiedSessionCommand() {
        if (typeof this._ensureVerifiedSessionCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 ensureVerifiedSession command is not attached');
        }
        return this._ensureVerifiedSessionCommand;
    }

    _getRegisterAccountCommand() {
        if (typeof this._registerAccountCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 registerAccount command is not attached');
        }
        return this._registerAccountCommand;
    }

    _getCompleteDesktopSocialSessionCommand() {
        if (typeof this._completeDesktopSocialSessionCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 completeDesktopSocialSession command is not attached');
        }
        return this._completeDesktopSocialSessionCommand;
    }

    _getLogoutCommand() {
        if (typeof this._logoutCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 logout command is not attached');
        }
        return this._logoutCommand;
    }

    _getScreenSharePolicyState() {
        if (!this._screenSharePolicyState) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 screen share policy state dependency is not attached');
        }
        return this._screenSharePolicyState;
    }

    _getCapabilityGateState() {
        if (!this._capabilityGateState) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 capability gate state dependency is not attached');
        }
        return this._capabilityGateState;
    }

    _getScreenWatchPreferencesState() {
        if (!this._screenWatchPreferencesState) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 screen-watch preferences state dependency is not attached');
        }
        return this._screenWatchPreferencesState;
    }

    _resolveWatchedScreenShareProducerIds(multiRoomManager, applyToProducerId) {
        if (applyToProducerId !== undefined && applyToProducerId !== null) {
            if (typeof applyToProducerId !== 'string') {
                throw new Error('[ClientV2RuntimeManagers] applyToProducerId must be a string or null');
            }
            const producerId = applyToProducerId;
            if (!producerId) {
                throw new Error('[ClientV2RuntimeManagers] applyToProducerId must not be empty');
            }
            return [producerId];
        }

        if (typeof multiRoomManager.getWatchedProducerIds !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MultiRoomManager requires getWatchedProducerIds() for receive preference application');
        }
        return multiRoomManager.getWatchedProducerIds();
    }

    async persistStreamQualityPreferencePatch(patch) {
        const write = this._streamQualityPreferenceWriteTail
            .catch(() => {})
            .then(async () => {
                const electronBridge = this._getElectronBridge();
                if (typeof electronBridge?.getAllPreferences !== 'function') {
                    throw new Error('[ClientV2RuntimeManagers] electron.getAllPreferences is required for stream quality persistence');
                }
                if (typeof electronBridge?.setPreference !== 'function') {
                    throw new Error('[ClientV2RuntimeManagers] electron.setPreference is required for stream quality persistence');
                }

                const preferences = await electronBridge.getAllPreferences();
                const next = mergeStreamQualityPreferences(
                    preferences?.[STREAM_QUALITY_PREFERENCE_KEY],
                    patch
                );
                const persisted = await electronBridge.setPreference(STREAM_QUALITY_PREFERENCE_KEY, next);
                if (persisted !== true) {
                    throw new Error('Failed to persist features.streamQuality preference');
                }
                return next;
            });
        this._streamQualityPreferenceWriteTail = write;
        return await write;
    }

    async setScreenShareReceivePreference({ quality, fps, applyToProducerId = null } = {}) {
        const patch = {};

        if (quality !== undefined) {
            patch.quality = quality;
        }
        if (fps !== undefined) {
            patch.fps = fps;
        }
        if (patch.quality === undefined && patch.fps === undefined) {
            throw new Error('[ClientV2RuntimeManagers] setScreenShareReceivePreference requires quality or fps');
        }

        const next = await this.persistStreamQualityPreferencePatch({
            screenWatchReceive: patch
        });

        const screenWatchPreferencesState = this._getScreenWatchPreferencesState();
        screenWatchPreferencesState.setStreamQualityPreferences(next);
        const requestedVideoLayers = getScreenWatchPreferredLayers(next);

        const multiRoomManager = requireRuntimeManager(resolveRuntimeMultiRoomManager(), 'MultiRoomManager');
        const screenWatchManager = requireRuntimeManager(getScreenWatchManager(), 'ScreenWatchManager');
        requireRuntimeManagerFunction(screenWatchManager, 'ScreenWatchManager', 'setWatchedProducerVideoLayers');
        const producerIds = this._resolveWatchedScreenShareProducerIds(multiRoomManager, applyToProducerId);
        for (const producerId of producerIds) {
            const selectedLayers = await screenWatchManager.setWatchedProducerVideoLayers(producerId, requestedVideoLayers);
            if (isMediaOperationRefusal(selectedLayers)) continue;
        }

        return {
            streamQualityPreferences: next,
            requestedVideoLayers,
            appliedProducerIds: producerIds
        };
    }

    _getLogOutputConfigState() {
        if (!this._logOutputConfigState) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 log output config state dependency is not attached');
        }
        return this._logOutputConfigState;
    }

    _getRoomDirectoryState() {
        if (!this._roomDirectoryState) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 room directory state dependency is not attached');
        }
        return this._roomDirectoryState;
    }

    _getClientV2NotificationDeliveryService() {
        if (!this._notificationDeliveryService) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 notification delivery service dependency is not attached');
        }
        return this._notificationDeliveryService;
    }

    _getClientV2VoiceStateSelector() {
        if (typeof this._selectClientV2VoiceState !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 voice state selector dependency is not attached');
        }
        return this._selectClientV2VoiceState;
    }

    _getClientV2JoinVoiceRoomCommand() {
        if (typeof this._joinVoiceRoomCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 joinVoiceRoom command dependency is not attached');
        }
        return this._joinVoiceRoomCommand;
    }

    _getClientV2LeaveVoiceRoomCommand() {
        if (typeof this._leaveVoiceRoomCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 leaveVoiceRoom command dependency is not attached');
        }
        return this._leaveVoiceRoomCommand;
    }

    _getClientV2AcceptConversationCallCommand() {
        if (typeof this._acceptConversationCallCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 acceptConversationCall command dependency is not attached');
        }
        return this._acceptConversationCallCommand;
    }

    _getClientV2DeclineConversationCallCommand() {
        if (typeof this._declineConversationCallCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 declineConversationCall command dependency is not attached');
        }
        return this._declineConversationCallCommand;
    }

    _getClientV2LeaveConversationCallCommand() {
        if (typeof this._leaveConversationCallCommand !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 leaveConversationCall command dependency is not attached');
        }
        return this._leaveConversationCallCommand;
    }

    _getApplyConversationCallTransition() {
        if (typeof this._applyConversationCallTransition !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] conversation-call transition owner dependency is not attached');
        }
        return this._applyConversationCallTransition;
    }

    _getClientV2JoinTextRoom() {
        if (typeof this._joinTextRoom !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] Client V2 joinTextRoom dependency is not attached');
        }
        return this._joinTextRoom;
    }

    _attachStartupOwnership(startupOwnership) {
        this._startupOwnership = validateClientV2StartupOwnership(startupOwnership);
    }

    _assertClientV2StartupOwnership(ownerName) {
        if (!this._startupOwnership) {
            throw new Error('[ClientV2RuntimeManagers] Client V2 startup ownership contract is not attached');
        }
        this._startupOwnership.assertOwned(ownerName);
    }

    _scheduleDeferredPreferenceServices(initFn) {
        return this._runtimeSoundEventsOwner.scheduleDeferredPreferenceServices(initFn);
    }

    /**
     * Set up preferences loading and saving
     */
    async setupPreferences(preferences) {
        console.log('[ClientV2RuntimeManagers] setupPreferences starting...');
        const prefsManager = this._getManager('preferencesManager');
        if (!prefsManager) {
            console.log('[ClientV2RuntimeManagers] No preferencesManager, skipping preferences setup');
            return;
        }

        const streamQualityPreferences = normalizeStreamQualityPreferences(preferences?.['features.streamQuality']);
        const encodingPresetsV2Enabled = streamQualityPreferences.screenShareSend.featureEnabled;
        this._getScreenWatchPreferencesState().setStreamQualityPreferences(streamQualityPreferences);
        const multiServerProfilesEnabled = this._normalizeFeatureFlag(
            preferences?.['features.multiServerProfiles'],
            true
        );
        this._getScreenSharePolicyState().mergeFeatureFlags({
            encodingPresetsV2: encodingPresetsV2Enabled,
            multiServerProfiles: multiServerProfilesEnabled
        });

        // Set up auto-save handlers (settings apply immediately on change)
        console.log('[ClientV2RuntimeManagers] Setting up auto-save handlers...');
        if (prefsManager.setupAutoSaveHandlers) {
            prefsManager.setupAutoSaveHandlers();
        }

        // Load all preferences
        console.log('[ClientV2RuntimeManagers] Setting preferences...');
        if (prefsManager.setPrefs) {
            const preferenceApplication = prefsManager.setPrefs(preferences);
            if (preferenceApplication && typeof preferenceApplication.then === 'function') {
                await preferenceApplication;
            }
        }

        const appUpdateController = this._getManager('appUpdateController');
        if (appUpdateController) {
            if (typeof appUpdateController.setupControls === 'function') {
                appUpdateController.setupControls();
            }
            if (typeof appUpdateController.loadPrefs === 'function') {
                appUpdateController.loadPrefs(preferences);
            }
        }

        this._getScreenSharePolicyState().mergeFeatureFlags({
            encodingPresetsV2: encodingPresetsV2Enabled,
            multiServerProfiles: multiServerProfilesEnabled
        });

        this._scheduleDeferredPreferenceServices(async () => {
            console.log('[ClientV2RuntimeManagers] Wiring media notification events to Client V2 delivery...');
            await this._initializeDeferredPreferenceServices();
        });

        console.log('[ClientV2RuntimeManagers] Preferences setup complete');
    }

    async _initializeDeferredPreferenceServices() {
        return await this._runtimeSoundEventsOwner.initializeDeferredPreferenceServices();
    }

    _normalizeFeatureFlag(value, defaultValue = true) {
        if (value === null || value === undefined) return !!defaultValue;
        if (typeof value === 'boolean') return value;
        const normalized = String(value).trim().toLowerCase();
        if (['false', '0', 'off', 'disabled', 'no'].includes(normalized)) return false;
        if (['true', '1', 'on', 'enabled', 'yes'].includes(normalized)) return true;
        return !!defaultValue;
    }


    /**
     * Check if initialization is complete
     */
    isReady() {
        return this.initialized;
    }

    _beginRoomMlsRequestRetirement() {
        for (const name of ROOM_MLS_REQUEST_RETIREMENT_ORDER) {
            const manager = this.managers.get(name);
            if (manager) this._runtimeManagerConstructionOwner.beginManagerDestroy(name, manager);
        }
    }

    /**
     * Final application teardown retries only unfinished managers, awaits all
     * stages in reverse construction order, and reports every failure.
     */
    beginShutdown(reason = 'runtime-destroy') {
        if (this._shutdown) return;
        this._shutdown = { failures: [], revocationStop: null };
        const start = (run) => {
            try { run(); } catch (error) { this._shutdown.failures.push(error); }
        };
        start(() => this.cancelTextRoomMlsEnrollment(reason));
        start(() => {
            const linking = this.managers.get('deviceLinkingManager');
            if (linking) this._runtimeManagerConstructionOwner.beginManagerDestroy('deviceLinkingManager', linking);
        });
        start(() => {
            const identity = this.managers.get('deviceIdentityManager');
            if (identity) this._shutdown.revocationStop = Promise.resolve(identity.stopPendingDeviceRevocationResumes()).then(
                () => null, (error) => new Error('[ClientV2RuntimeManagers] deviceIdentityManager.stopPendingDeviceRevocationResumes() failed', { cause: error })
            );
        });
        start(() => {
            const connection = this.managers.get('connectionSocketEngine');
            if (connection) this._runtimeManagerConstructionOwner.beginManagerDestroy('connectionSocketEngine', connection);
        });
    }

    destroy() {
        if (this._destroyInFlight) return this._destroyInFlight;
        let resolveDestroy;
        let rejectDestroy;
        this._destroyInFlight = new Promise((resolve, reject) => { resolveDestroy = resolve; rejectDestroy = reject; });
        const completion = this._destroyInFlight;
        this.beginShutdown();
        const finishing = (async () => {
            const failures = this._shutdown.failures.splice(0);
            const contactReplayOwner = this.managers.get('deviceLinkingManager');
            if (contactReplayOwner) {
                try {
                    await this._runtimeManagerConstructionOwner.destroyManager('deviceLinkingManager', contactReplayOwner);
                    this._deleteRuntimeProperty('deviceLinkingManager');
                    this.managers.delete('deviceLinkingManager');
                } catch (error) {
                    failures.push(new Error('[ClientV2RuntimeManagers] deviceLinkingManager.destroy() failed', { cause: error }));
                }
            }
            const revocationFailure = await this._shutdown.revocationStop;
            this._shutdown.revocationStop = null;
            if (revocationFailure) failures.push(revocationFailure);
            const connectionSocketEngine = this.managers.get('connectionSocketEngine');
            if (connectionSocketEngine) {
                try {
                    await this._runtimeManagerConstructionOwner.destroyManager('connectionSocketEngine', connectionSocketEngine);
                    this._deleteRuntimeProperty('connectionSocketEngine');
                    this.managers.delete('connectionSocketEngine');
                } catch (error) {
                    failures.push(new Error('[ClientV2RuntimeManagers] connectionSocketEngine.destroy() failed', { cause: error }));
                }
            }
            if (!this._runtimeSessionSyncDestroyed) {
                try {
                    await this._runtimeSessionSyncOwner.destroy();
                    this._runtimeSessionSyncDestroyed = true;
                } catch (error) {
                    failures.push(new Error('[ClientV2RuntimeManagers] runtimeSessionSync.destroy() failed', { cause: error }));
                }
            }

            if (!this._runtimeManagerConstructionDestroyed) {
                try {
                    await this._runtimeManagerConstructionOwner.destroy();
                    this._runtimeManagerConstructionDestroyed = true;
                } catch (error) {
                    failures.push(new Error('[ClientV2RuntimeManagers] runtimeManagerConstruction.destroy() failed', { cause: error }));
                }
            }

            const names = Array.from(this.managers.keys()).reverse();
            let roomMlsRequestRetirementBegun = false;
            for (const name of names) {
                if (name === 'deviceLinkingManager' || name === 'connectionSocketEngine') {
                    continue;
                }
                console.debug(`[ClientV2RuntimeManagers] Destroying ${name}`);
                const manager = this.managers.get(name);
                try {
                    if (!roomMlsRequestRetirementBegun && ROOM_MLS_REQUEST_RETIREMENT_ORDER.includes(name)) {
                        roomMlsRequestRetirementBegun = true;
                        this._beginRoomMlsRequestRetirement();
                    }
                    if (!this._runtimeManagerConstructionOwner.isExternallyOwnedManager(name)) {
                        await this._runtimeManagerConstructionOwner.destroyManager(name, manager);
                    }
                    this._deleteRuntimeProperty(name);
                    this.managers.delete(name);
                } catch (error) {
                    failures.push(new Error(`[ClientV2RuntimeManagers] ${name}.destroy() failed`, { cause: error }));
                }
            }

            if (!this._runtimeSoundEventsDestroyed) {
                try {
                    await this._runtimeSoundEventsOwner.destroy();
                    this._runtimeSoundEventsDestroyed = true;
                } catch (error) {
                    failures.push(new Error('[ClientV2RuntimeManagers] runtimeSoundEvents.destroy() failed', { cause: error }));
                }
            }
            if (this._globalErrorHandlersAttached) {
                try {
                    this._removeGlobalEventListener('unhandledrejection', this._unhandledRejectionHandler);
                    this._removeGlobalEventListener('error', this._globalErrorHandler);
                    this._globalErrorHandlersAttached = false;
                    this._unhandledRejectionHandler = null;
                    this._globalErrorHandler = null;
                } catch (error) {
                    failures.push(new Error('[ClientV2RuntimeManagers] global error handler cleanup failed', { cause: error }));
                }
            }
            if (failures.length > 0) {
                this.initialized = true;
                throw new AggregateError(failures, '[ClientV2RuntimeManagers] Cleanup stages failed');
            }
            this._elementCache.clear();
            this._selectorCache.clear();
            this.initialized = false;
            this._shutdown = null;
            console.log('[ClientV2RuntimeManagers] Cleanup complete');
        })();
        finishing.then((value) => {
            this._destroyInFlight = null;
            resolveDestroy(value);
        }, (error) => {
            this._destroyInFlight = null;
            rejectDestroy(error);
        });
        return completion;
    }
}

export { ClientV2RuntimeManagers };
export const clientV2RuntimeManagers = new ClientV2RuntimeManagers();

import { createLocalStateSetAsideNotice } from './ui/createLocalStateSetAsideNotice.js';
import { createFirstServerProfileOwner } from './startup/createFirstServerProfileOwner.js';
import { createElectronBridge } from './adapters/createElectronBridge.js';
import { ChatGateway } from './chat/ChatGateway.js';
import { FileUploadHandler } from './chat/support/FileUploadHandler.js';
import { routeDocumentPaste } from './chat/support/composerFileRouting.js';
import { createAppKernel } from './core/createAppKernel.js';
import {
    createAuthSessionState,
    createRoomDirectoryState,
    createSelectedAudioOutputState
} from './core/kernel/stateFactories.js';
import { createChatPresentationDependencies } from './dependencies/createChatPresentationDependencies.js';
import {
    installManagePrivateConversationModal,
    installNewPrivateConversationModal
} from './ui/installPrivateConversationModals.js';
import {
    createReusedStoreAdapters,
    ensureClientV2ServerProfileStore
} from './shared/createReusedStoreAdapters.js';
import { initializeChatBootstrap } from './chat/ChatBootstrapAdapter.js';
import { createAppLogger, DEFAULT_OUTPUT_CONFIG } from '../logConf.js';
import { ensureConsoleInterceptorInstalled } from '../consoleInterceptor.js';
import { socketGateway, socketMessages } from './runtime/socketRuntime.js';
import { createClientV2BrowserRuntime } from './runtime/createBrowserRuntime.js';
import { DiagnosticsPanel } from '../diagnostics/dashboard/DiagnosticsPanel.js';
import { ForumView } from '../forum/ForumView.js';
import { createDiagnosticsOwner } from './services/createDiagnosticsOwner.js';
import { clientV2RuntimeManagers } from './startup/ClientV2RuntimeManagers.js';
import { initializeKernelRuntimeManagers, createClientV2StartupOwnershipContract, createClientV2LogOutputConfigState } from './startup/initializeKernelRuntimeManagers.js';
import { createLifecycleCleanupTransaction } from './startup/createLifecycleCleanupTransaction.js';
import {
    attachRoomDirectoryState,
    attachAuthSessionState,
    attachSelectedAudioOutputState,
    attachScreenSharePolicyState,
    attachCapabilityGateState,
    attachScreenWatchPreferencesState
} from '../mediasoup/roomRuntimeState.js';
import {
    joinVoiceRoom,
    leaveCurrentVoiceRoom,
    retireCurrentVoiceRoomForAccessLoss
} from '../mediasoup/voiceRoomCommands.js';
import { getActiveVoiceSession } from '../mediasoup/mediaRuntimeManagers.js';
import { createProfileServerUrl } from './shared/sessionProfileContract.js';
import * as ChatDTOContract from '../../shared/chatDtoContract.mjs';

const clientV2RuntimeObject = globalThis;
const CLIENT_V2_CLIENT_ID_SOURCE = 'client-v2-startup-client-id';
const CLIENT_V2_SELECTED_AUDIO_OUTPUT_SOURCE = 'client-v2-startup-selected-audio-output';
let rendererRuntimeHandlersInstalled = false;
let clientV2ClientIdInitialized = false;
let clientV2KernelCommands = null;
let clientV2KernelSelectors = null;
let clientV2NotificationDeliveryService = null;
let clientV2ConversationSendReplyOwner = null;
let clientV2ConversationControlOwner = null;
let clientV2ConversationNavigationOwner = null;
let clientV2ForumView = null;
let clientV2TeardownApplication = null;
let refreshDirectoryCommand = null;
const clientV2AuthSessionState = createAuthSessionState();
const clientV2RoomDirectoryState = createRoomDirectoryState();
const clientV2SelectedAudioOutputState = createSelectedAudioOutputState();
let clientV2ChatServerProfileStore = null;

function requireClientV2ChatResourcePath(path) {
    const resourcePath = typeof path === 'string' ? path.trim() : '';
    if (!resourcePath || !resourcePath.startsWith('/')) {
        throw new Error('[ClientV2] Chat bootstrap authenticated URL resolution requires an absolute resource path');
    }
    return resourcePath;
}

function attachClientV2ChatServerProfileStore(serverProfileStore) {
    if (!serverProfileStore || typeof serverProfileStore.getActiveServer !== 'function') {
        throw new Error('[ClientV2] Chat bootstrap URL resolver requires server profile store ownership');
    }
    clientV2ChatServerProfileStore = serverProfileStore;
}

function resolveClientV2ChatServerAuthUrl(path) {
    if (!clientV2ChatServerProfileStore) {
        throw new Error('[ClientV2] Chat bootstrap authenticated URL resolver is not initialized');
    }
    const activeProfile = clientV2ChatServerProfileStore.getActiveServer();
    const serverUrl = createProfileServerUrl(activeProfile, 'chat bootstrap active server profile');
    return `${serverUrl}${requireClientV2ChatResourcePath(path)}`;
}

function dispatchClientV2StartupFailed(runtimeObject, startupFailure) {
    if (
        typeof runtimeObject.dispatchEvent === 'function' &&
        typeof runtimeObject.CustomEvent === 'function'
    ) {
        runtimeObject.dispatchEvent(new CustomEvent('client-v2-startup-failed', {
            detail: startupFailure
        }));
        return true;
    }
    return false;
}

function createClientV2Contracts() {
    return Object.freeze({
        chatDTO: Object.freeze({ ...ChatDTOContract })
    });
}

const clientV2LogOutputConfigState = createClientV2LogOutputConfigState(DEFAULT_OUTPUT_CONFIG);
const clientV2BrowserRuntime = createClientV2BrowserRuntime(clientV2RuntimeObject);
socketMessages.configureSocketMessages({
    webSocketOpenState: clientV2BrowserRuntime.getWebSocketClass().OPEN
});
socketGateway.configureScheduler({
    scheduleTimeout: clientV2BrowserRuntime.scheduleTimeout,
    clearScheduledTimeout: clientV2BrowserRuntime.clearScheduledTimeout
});
const clientV2DiagnosticsOwner = createDiagnosticsOwner({
    getElectronBridge: clientV2BrowserRuntime.getElectronBridge,
    getTelemetryCollector: () => (
        clientV2RuntimeManagers.getCaptureProviderLifecycleOwner()?.getTelemetryCollector() || null
    ),
    logger: console
});

clientV2RuntimeObject.appLogger = createAppLogger({
    getOutputConfig: () => clientV2LogOutputConfigState.getOutputConfig(),
    getRestoreOriginalConsole: () => clientV2RuntimeObject.restoreOriginalConsole || null,
    getElectronBridge: clientV2BrowserRuntime.getElectronBridge,
    consoleObject: console
});
ensureConsoleInterceptorInstalled({
    globalScope: clientV2RuntimeObject,
    getOutputConfig: () => clientV2LogOutputConfigState.getOutputConfig(),
    getAppLogger: () => clientV2RuntimeObject.appLogger || null,
    setRestoreOriginalConsole: (restoreFn) => {
        clientV2RuntimeObject.restoreOriginalConsole = restoreFn;
    },
    setOutputConfig: (config) => {
        clientV2LogOutputConfigState.setOutputConfig(config);
    },
    consoleObject: console
});
const clientV2StartupOwnership = createClientV2StartupOwnershipContract();
clientV2StartupOwnership.markOwned('direct-runtime-loading');
const clientV2Contracts = createClientV2Contracts();

async function createChatTransportDependencies() {
    if (typeof ChatGateway !== 'function') {
        throw new Error('[ClientV2] ChatGateway module did not export ChatGateway');
    }
    if (typeof FileUploadHandler !== 'function') {
        throw new Error('[ClientV2] FileUploadHandler module did not export FileUploadHandler');
    }

    return Object.freeze({
        source: 'client-v2-chat-transport-dependencies',
        ChatGatewayClass: ChatGateway,
        FileUploadHandlerClass: FileUploadHandler
    });
}

async function waitForDocumentReady(documentObject) {
    if (!documentObject || documentObject.readyState !== 'loading') {
        return;
    }

    await new Promise((resolve) => {
        documentObject.addEventListener('DOMContentLoaded', resolve, { once: true });
    });
}

function createClientV2ClientId(runtimeObject) {
    const cryptoObject = runtimeObject.crypto;
    if (!cryptoObject || typeof cryptoObject.getRandomValues !== 'function') {
        throw new Error('[ClientV2] crypto.getRandomValues is required to create clientId');
    }

    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    const randomValues = new Uint32Array(8);
    cryptoObject.getRandomValues(randomValues);
    for (let index = 0; index < randomValues.length; index += 1) {
        result += chars.charAt(randomValues[index] % chars.length);
    }
    return result.toLowerCase();
}

function ensureClientV2ClientId(runtimeObject) {
    const existingClientId = typeof runtimeObject.clientId === 'string'
        ? runtimeObject.clientId
        : '';
    if (existingClientId) {
        if (clientV2ClientIdInitialized !== true) {
            throw new Error('[ClientV2] Existing clientId is not owned by Client V2 startup');
        }
        return existingClientId;
    }

    const clientId = createClientV2ClientId(runtimeObject);
    runtimeObject.clientId = clientId;
    clientV2ClientIdInitialized = true;
    runtimeObject.appLogger?.client?.debug?.('[ClientV2] Generated startup clientId', {
        source: CLIENT_V2_CLIENT_ID_SOURCE
    });
    return clientId;
}

function normalizeSelectedAudioOutputDeviceId(value) {
    if (value == null || value === 'default') {
        return '';
    }
    return String(value);
}

function ensureClientV2SelectedAudioOutput(runtimeObject, bootstrapSnapshot) {
    const persistedAudioOutput = normalizeSelectedAudioOutputDeviceId(
        bootstrapSnapshot?.preferences?.audioOutput
    );
    clientV2SelectedAudioOutputState.setDeviceId('');
    runtimeObject.appLogger?.client?.debug?.('[ClientV2] Seeded startup selectedAudioOutput', {
        source: CLIENT_V2_SELECTED_AUDIO_OUTPUT_SOURCE,
        hasPersistedOutput: Boolean(persistedAudioOutput),
        selectedOutputValidated: false
    });
    return '';
}

function activateClientV2TextChatTab(runtimeObject, chatUI) {
    const documentObject = runtimeObject?.document;
    if (!documentObject || typeof documentObject.querySelector !== 'function') {
        throw new Error('[ClientV2] Text chat tab activation requires a document');
    }

    const textTabButton = documentObject.querySelector('.subtab-button[data-subtab="textChat"]');
    const textChatSubtab = documentObject.getElementById('textChatSubtab');
    if (!textTabButton || !textChatSubtab) {
        throw new Error('[ClientV2] Text chat tab activation requires canonical text chat controls');
    }

    documentObject.querySelectorAll('.subtab-button').forEach((button) => {
        button.classList.toggle('active', button === textTabButton);
    });
    documentObject.querySelectorAll('.subtab-content').forEach((content) => {
        content.classList.toggle('active', content === textChatSubtab);
    });

    const chatMainHeader = documentObject.getElementById('chatMainHeader');
    if (chatMainHeader) {
        chatMainHeader.dataset.activeSubtab = 'textChat';
    }
}


function getRefreshDirectoryCommand() {
    if (typeof refreshDirectoryCommand !== 'function') {
        throw new Error('[ClientV2] refreshDirectory command is not attached');
    }
    return refreshDirectoryCommand;
}

function getClientV2Command(commandName) {
    const normalizedCommandName = typeof commandName === 'string' ? commandName.trim() : '';
    if (!normalizedCommandName) {
        throw new Error('[ClientV2] Client V2 command lookup requires commandName');
    }
    const command = clientV2KernelCommands?.[normalizedCommandName];
    if (typeof command !== 'function') {
        throw new Error(`[ClientV2] Client V2 command is not attached: ${normalizedCommandName}`);
    }
    return command;
}

function getNotificationDeliveryService() {
    if (!clientV2NotificationDeliveryService) {
        throw new Error('[ClientV2] notification delivery service is not attached');
    }
    return clientV2NotificationDeliveryService;
}

function getConversationControlOwner() {
    if (!clientV2ConversationControlOwner) {
        throw new Error('[ClientV2] conversation control owner is not attached');
    }
    return clientV2ConversationControlOwner;
}

function getConversationSendReplyOwner() {
    if (!clientV2ConversationSendReplyOwner) {
        throw new Error('[ClientV2] conversation send/reply owner is not attached');
    }
    return clientV2ConversationSendReplyOwner;
}

function getConversationNavigationOwner() {
    if (!clientV2ConversationNavigationOwner) {
        throw new Error('[ClientV2] conversation navigation owner is not attached');
    }
    return clientV2ConversationNavigationOwner;
}

function getActiveConversationRoomId() {
    if (!clientV2ConversationNavigationOwner) {
        return null;
    }
    return clientV2ConversationNavigationOwner.getActiveRoomId();
}

function installRendererRuntimeHandlers(runtimeObject, documentObject, browserRuntime, commandDependencies) {
    if (rendererRuntimeHandlersInstalled) {
        return;
    }
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] Renderer runtime handlers require runtimeObject');
    }
    if (!documentObject || typeof documentObject.addEventListener !== 'function') {
        throw new Error('[ClientV2] Renderer runtime handlers require documentObject');
    }
    if (
        !browserRuntime
        || typeof browserRuntime.getWebSocketClass !== 'function'
        || typeof browserRuntime.getElectronBridge !== 'function'
    ) {
        throw new Error('[ClientV2] Renderer runtime handlers require browserRuntime dependencies');
    }
    if (
        !commandDependencies
        || typeof commandDependencies.getRefreshDirectoryCommand !== 'function'
        || typeof commandDependencies.getConnectionSocket !== 'function'
        || typeof commandDependencies.getForumView !== 'function'
    ) {
        throw new Error('[ClientV2] Renderer runtime handlers require command dependencies');
    }
    const webSocketClass = browserRuntime.getWebSocketClass();
    const electronBridge = browserRuntime.getElectronBridge();

    rendererRuntimeHandlersInstalled = true;

    runtimeObject.addEventListener?.('securitypolicyviolation', (event) => {
        try {
            electronBridge.reportCspViolation?.({
                blockedURI: event.blockedURI,
                violatedDirective: event.violatedDirective,
                documentURI: event.documentURI,
                originalPolicy: event.originalPolicy,
                sourceFile: event.sourceFile,
                lineNumber: event.lineNumber,
                columnNumber: event.columnNumber
            });
        } catch (error) {
            console.warn('[ClientV2] Failed to report CSP violation', error);
        }
    });

    const refreshRoomsButton = documentObject.getElementById?.('btn_refreshRooms') || null;
    if (refreshRoomsButton) {
        refreshRoomsButton.addEventListener('click', async () => {
            runtimeObject.appLogger?.client?.debug?.('[ClientV2] Refresh rooms button clicked');

            const connectionSocket = commandDependencies.getConnectionSocket();
            if (connectionSocket && connectionSocket.readyState === webSocketClass.OPEN) {
                const refreshDirectory = commandDependencies.getRefreshDirectoryCommand();
                await refreshDirectory();
                return;
            }

            browserRuntime.showAlert('Not connected to server. Please connect first.');
        });
    }

    installNewPrivateConversationModal(documentObject, { getClientV2Command, browserRuntime });
    installManagePrivateConversationModal(documentObject, { getClientV2Command });

    documentObject.addEventListener('paste', (event) => {
        routeDocumentPaste(event, {
            documentObject,
            getChatServices: () => runtimeObject.chatServices || null,
            getForumView: commandDependencies.getForumView,
            showNotice: (message) => browserRuntime.showAlert(message)
        });
    });
}

function installDiagnosticsAndControlSectionHandlers(runtimeObject, documentObject, browserRuntime) {
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] Diagnostics/control handlers require runtimeObject');
    }
    if (!documentObject || typeof documentObject.addEventListener !== 'function') {
        throw new Error('[ClientV2] Diagnostics/control handlers require documentObject');
    }
    if (typeof DiagnosticsPanel !== 'function') {
        throw new Error('[ClientV2] DiagnosticsPanel module did not export DiagnosticsPanel');
    }
    if (!browserRuntime || typeof browserRuntime.getElectronBridge !== 'function') {
        throw new Error('[ClientV2] Diagnostics/control handlers require browserRuntime.getElectronBridge');
    }
    const installHandlers = () => {
        const diagnosticsPanelOptions = {
            getElectronBridge: browserRuntime.getElectronBridge,
            getDiagnosticsOwner: () => clientV2DiagnosticsOwner,
            getActiveVoiceSession: () => getActiveVoiceSession(),
            webSocketOpenState: browserRuntime.getWebSocketClass().OPEN,
            addEventListener: browserRuntime.addEventListener,
            removeEventListener: browserRuntime.removeEventListener,
            sendSocketRequest: async (socket, payload) => {
                return await socketMessages.sendSocketMessage(socket, payload, {
                    owner: 'client-v2-diagnostics-panel'
                });
            }
        };

        const ensureDiagnosticsPanel = () => {
            clientV2DiagnosticsOwner.start();
            if (runtimeObject.diagnosticsPanel) {
                return runtimeObject.diagnosticsPanel;
            }

            runtimeObject.diagnosticsPanel = new DiagnosticsPanel(diagnosticsPanelOptions);
            console.log('[ClientV2] DiagnosticsPanel initialized. Toggle with Ctrl+Shift+D');
            return runtimeObject.diagnosticsPanel;
        };

        const handleDiagnosticsBootstrapToggle = (event) => {
            if (!event.ctrlKey || !event.shiftKey || event.key.toLowerCase() !== 'd') {
                return;
            }

            event.preventDefault();
            const diagnosticsPanel = ensureDiagnosticsPanel();
            if (diagnosticsPanel && typeof diagnosticsPanel.show === 'function') {
                diagnosticsPanel.show();
            } else if (diagnosticsPanel && typeof diagnosticsPanel.toggle === 'function') {
                diagnosticsPanel.toggle();
            }

            documentObject.removeEventListener('keydown', handleDiagnosticsBootstrapToggle);
        };

        runtimeObject.ensureDiagnosticsPanel = ensureDiagnosticsPanel;
        let diagnosticsTeardownComplete = false;
        const teardownProcessDiagnostics = () => {
            if (diagnosticsTeardownComplete) {
                return;
            }
            diagnosticsTeardownComplete = true;
            documentObject.removeEventListener('keydown', handleDiagnosticsBootstrapToggle);
            runtimeObject.removeEventListener('beforeunload', teardownProcessDiagnostics);
            if (runtimeObject.diagnosticsPanel) {
                runtimeObject.diagnosticsPanel.destroy();
                delete runtimeObject.diagnosticsPanel;
            }
            clientV2DiagnosticsOwner.stop();
            if (runtimeObject.ensureDiagnosticsPanel === ensureDiagnosticsPanel) {
                delete runtimeObject.ensureDiagnosticsPanel;
            }
            if (runtimeObject.clientV2TeardownDiagnostics === teardownProcessDiagnostics) {
                delete runtimeObject.clientV2TeardownDiagnostics;
            }
        };
        runtimeObject.clientV2TeardownDiagnostics = teardownProcessDiagnostics;
        runtimeObject.addEventListener('beforeunload', teardownProcessDiagnostics, { once: true });
        documentObject.addEventListener('keydown', handleDiagnosticsBootstrapToggle);

        documentObject.querySelectorAll('.control-section-toggle').forEach((toggle) => {
            toggle.addEventListener('click', function onToggleClick() {
                const targetId = this.getAttribute('data-target');
                const targetSection = documentObject.getElementById(targetId);
                const isExpanded = this.getAttribute('aria-expanded') === 'true';

                if (isExpanded) {
                    this.setAttribute('aria-expanded', 'false');
                    targetSection.classList.remove('expanded');
                    targetSection.classList.add('collapsed');
                } else {
                    this.setAttribute('aria-expanded', 'true');
                    targetSection.classList.remove('collapsed');
                    targetSection.classList.add('expanded');
                }
            });

            toggle.setAttribute('aria-expanded', 'false');
        });
    };

    if (documentObject.readyState === 'loading') {
        documentObject.addEventListener('DOMContentLoaded', installHandlers, { once: true });
        return;
    }

    installHandlers();
}


async function bootstrapClientV2(runtimeObject, dependencies = {}) {
    clientV2StartupOwnership.markOwned('bootstrap-starting');
    const lifecycle = createLifecycleCleanupTransaction({ label: 'Client V2 application' });
    let kernel = null;
    let teardownApplication = null;
    let forumView = null;
    function beginApplicationShutdown(reason) {
        const failures = [];
        for (const start of [() => kernel?.beginShutdown(reason), () => clientV2RuntimeManagers.beginShutdown(reason)]) {
            try { start(); } catch (error) { failures.push(error); }
        }
        return failures;
    }

    lifecycle.register('browser-dialog-sweep', () => clientV2BrowserRuntime.cancelAllDialogs());

    try {
        if (!runtimeObject || typeof runtimeObject !== 'object') {
            throw new Error('[ClientV2] Bootstrap requires runtimeObject');
        }
        if (!socketGateway) {
            throw new Error('[ClientV2] Bootstrap requires socketGateway');
        }

        await waitForDocumentReady(runtimeObject.document);
        clientV2StartupOwnership.markStage('bootstrap-running');
        const clientId = ensureClientV2ClientId(runtimeObject);

        const electronBridge = createElectronBridge({
            electronBridge: clientV2BrowserRuntime.getElectronBridge()
        });

        let bootstrapSnapshot = await electronBridge.getClientV2BootstrapSnapshot();
        const localStateSetAsideNotice = createLocalStateSetAsideNotice({ documentObject: runtimeObject.document, electronBridge });
        lifecycle.register('local-state-set-aside-notice', () => localStateSetAsideNotice.dispose());
        localStateSetAsideNotice.publish('settings', bootstrapSnapshot.localStateSetAside.settings);
        clientV2RuntimeManagers.attachLocalStateSetAsideNotice(localStateSetAsideNotice);
        ensureClientV2SelectedAudioOutput(runtimeObject, bootstrapSnapshot);
        const serverProfileStore = ensureClientV2ServerProfileStore({
            runtimeObject,
            electronBridge,
            bootstrapPreferences: bootstrapSnapshot.preferences,
            bootstrapSnapshot
        });
        if (serverProfileStore.getServers().length === 0) {
            clientV2StartupOwnership.markStage('first-server-profile-required');
            const firstServerProfileOwner = createFirstServerProfileOwner({
                documentObject: runtimeObject.document,
                serverListStore: serverProfileStore,
                logger: runtimeObject.appLogger.client
            });
            lifecycle.register('first-server-profile', () => firstServerProfileOwner.dispose());
            const firstServerProfile = await firstServerProfileOwner.waitForFirstServerProfile();
            if (firstServerProfile.disposition === 'disposed') {
                return;
            }
            bootstrapSnapshot = await electronBridge.getClientV2BootstrapSnapshot();
            clientV2StartupOwnership.markStage('bootstrap-running');
        }
        const reusedStores = await createReusedStoreAdapters({
            runtimeObject,
            electronBridge,
            bootstrapPreferences: bootstrapSnapshot.preferences,
            bootstrapSnapshot
        });
        attachClientV2ChatServerProfileStore(reusedStores.serverProfiles.raw);
        attachRoomDirectoryState(clientV2RoomDirectoryState);
        attachAuthSessionState(clientV2AuthSessionState);
        attachSelectedAudioOutputState(clientV2SelectedAudioOutputState);
        const runtimeManagers = clientV2RuntimeManagers;
        if (
            !runtimeManagers
            || typeof runtimeManagers.attachClientId !== 'function'
            || typeof runtimeManagers.initialize !== 'function'
        ) {
            throw new Error('[ClientV2] ClientV2RuntimeManagers module did not provide the startup contract');
        }
        lifecycle.register('runtime-managers', () => runtimeManagers.destroy());
        runtimeManagers.attachClientId(clientId);
        kernel = createAppKernel({
            runtimeObject,
            runtimeManagers,
            electronBridge,
            socketGateway,
            messageRenderer: dependencies.messageRenderer,
            socketMessages,
            logOutputConfigState: clientV2LogOutputConfigState,
            authSessionState: clientV2AuthSessionState,
            roomDirectoryState: clientV2RoomDirectoryState,
            selectedAudioOutputState: clientV2SelectedAudioOutputState,
            clientId,
            getActiveVoiceSession,
            voiceRoomCommands: {
                joinVoiceRoom,
                leaveVoiceRoom: leaveCurrentVoiceRoom,
                retireVoiceRoomForAccessLoss: retireCurrentVoiceRoomForAccessLoss
            },
            webSocketClass: clientV2BrowserRuntime.getWebSocketClass(),
            browserRuntime: clientV2BrowserRuntime,
            scheduleTimeout: clientV2BrowserRuntime.scheduleTimeout,
            clearScheduledTimeout: clientV2BrowserRuntime.clearScheduledTimeout,
            activateChatTab: () => activateClientV2TextChatTab(runtimeObject, dependencies.chatUI),
            reusedStores
        });
        lifecycle.register('kernel-destroy', () => kernel.destroy());
        attachScreenSharePolicyState(kernel.screenSharePolicyState);
        attachCapabilityGateState(kernel.capabilityGateState);
        attachScreenWatchPreferencesState(kernel.screenWatchPreferencesState);
        clientV2KernelCommands = kernel.commands;
        clientV2KernelSelectors = kernel.selectors;

        // mirror call/share state to the main process so the tray can
        // surface live media while the window is hidden. The runtime sync
        // already lands voice/screenShares in the store; only send on change.
        const unsubscribeTrayMediaState = kernel.store.subscribeSelector(
            (state) => ({
                inVoiceRoom: Boolean(state.voice?.activeRoomId),
                isSharing: state.screenShares?.localShare?.isSharing === true,
                roomName: state.voice?.roomName || null
            }),
            (mediaState) => {
                electronBridge.setActiveMediaState(mediaState);
            },
            (a, b) => a.inVoiceRoom === b.inVoiceRoom && a.isSharing === b.isSharing && a.roomName === b.roomName
        );
        lifecycle.register('tray-media-state', () => {
            unsubscribeTrayMediaState();
            electronBridge.setActiveMediaState({ inVoiceRoom: false, isSharing: false, roomName: null });
        });
        electronBridge.setActiveMediaState({ inVoiceRoom: false, isSharing: false, roomName: null });
        const unsubscribeVoiceMediaState = kernel.store.subscribeSelector(
            (state) => state.voice,
            () => runtimeManagers.getRenderedRoomOwner().renderVoiceMediaState()
        );
        lifecycle.register('voice-media-state', unsubscribeVoiceMediaState);

        const leaveVoiceIfActive = (trigger) => {
            const voiceState = clientV2KernelSelectors?.getState?.()?.voice || null;
            if (!voiceState?.activeRoomId) {
                return;
            }
            runtimeObject.appLogger?.client?.debug?.(`[ClientV2] ${trigger}: leaving active voice room`, {
                roomId: voiceState.activeRoomId
            });
            Promise.resolve(clientV2KernelCommands?.leaveVoiceRoom?.()).catch((error) => {
                runtimeObject.appLogger?.client?.debug?.('[ClientV2] Best-effort voice leave during teardown failed', {
                    trigger,
                    error: error?.message || String(error)
                });
            });
        };
        const removeAppCloseDrain = electronBridge.onAppCloseDrainRequest(
            () => runtimeManagers.getPreferencesManager().closePreferenceAdmission()
        );
        lifecycle.register('app-close-drain', removeAppCloseDrain);

        const beforeUnloadHandler = () => leaveVoiceIfActive('beforeunload');
        runtimeObject.addEventListener('beforeunload', beforeUnloadHandler);
        lifecycle.register('beforeunload-listener', () => {
            runtimeObject.removeEventListener('beforeunload', beforeUnloadHandler);
        });
        const removeSystemSuspend = electronBridge.onSystemSuspend(() => {
            leaveVoiceIfActive('system-suspend');
            clientV2RuntimeManagers.getSessionSocketConnectionOperations().holdForSystemSuspend();
        });
        lifecycle.register('system-suspend-listener', removeSystemSuspend);
        const removeSystemResume = electronBridge.onSystemResume(() => {
            runtimeObject.appLogger?.client?.debug?.('[ClientV2] System resumed after suspend; re-arming reconnect');
            clientV2RuntimeManagers.getSessionSocketConnectionOperations().rearmReconnect();
        });
        lifecycle.register('system-resume-listener', removeSystemResume);

        clientV2NotificationDeliveryService = kernel.notificationDeliveryService;
        clientV2ConversationSendReplyOwner = kernel.conversationSendReplyOwner;
        clientV2ConversationControlOwner = kernel.conversationControlOwner;
        clientV2ConversationNavigationOwner = kernel.conversationNavigationOwner;
        refreshDirectoryCommand = kernel.commands.refreshDirectory;

        teardownApplication = async function teardownClientV2Application() {
            const failures = beginApplicationShutdown('application-teardown');
            try { await lifecycle.teardown(); } catch (error) { failures.push(error); }
            if (failures.length) throw new AggregateError(failures, '[ClientV2] Application cleanup failed');
            if (runtimeObject.clientV2TeardownApplication === teardownApplication) {
                delete runtimeObject.clientV2TeardownApplication;
            }
            if (runtimeObject.clientV2ForumView === forumView) {
                delete runtimeObject.clientV2ForumView;
            }
            clientV2KernelCommands = null;
            clientV2KernelSelectors = null;
            clientV2NotificationDeliveryService = null;
            clientV2ConversationSendReplyOwner = null;
            clientV2ConversationControlOwner = null;
            clientV2ConversationNavigationOwner = null;
            refreshDirectoryCommand = null;
            clientV2ChatServerProfileStore = null;
            if (clientV2ForumView === forumView) {
                clientV2ForumView = null;
            }
            if (clientV2TeardownApplication === teardownApplication) {
                clientV2TeardownApplication = null;
            }
        };
        clientV2TeardownApplication = teardownApplication;
        runtimeObject.clientV2TeardownApplication = teardownApplication;
        forumView = new ForumView({
            commands: kernel.commands,
            store: kernel.store,
            messageRenderer: dependencies.messageRenderer,
            ReactionsControllerClass: dependencies.ReactionsControllerClass,
            getSyntaxHighlighter: dependencies.getSyntaxHighlighter,
            getToolbarButtons: dependencies.getToolbarButtons,
            getOverType: dependencies.getOverType,
            getViewportSize: () => clientV2BrowserRuntime.getViewportSize(),
            getChatUI: () => dependencies.chatUI,
            runtimeObject,
            documentObject: runtimeObject.document
        });
        lifecycle.register('forum-view', () => forumView.stop());
        forumView.start();
        clientV2ForumView = forumView;
        runtimeObject.clientV2ForumView = forumView;
        await initializeKernelRuntimeManagers(runtimeManagers, {
            kernel, clientId, chatUI: dependencies.chatUI, electronBridge, appLogger: runtimeObject.appLogger,
            browserRuntime: clientV2BrowserRuntime, reusedStores, startupOwnership: clientV2StartupOwnership
        });
        kernel.markRuntimeReady();
        clientV2StartupOwnership.markStage('direct-runtime-loaded');

        await kernel.commands.bootstrap({ bootstrapSnapshot });

        clientV2BrowserRuntime.getElectronBridge().completeAppBootstrap().then((result) => {
            if (!result.success) throw new Error(result.error);
        }).catch((error) => {
            console.error('[AutoUpdate] Failed to acknowledge application bootstrap:', error);
        });

        if (typeof runtimeObject.dispatchEvent === 'function' && typeof runtimeObject.CustomEvent === 'function') {
            runtimeObject.dispatchEvent(new CustomEvent('client-v2-kernel-ready'));
        }
        clientV2StartupOwnership.markStage('ready');
    } catch (error) {
        let failure = error;
        try {
            if (teardownApplication) {
                await teardownApplication();
            } else {
                const failures = beginApplicationShutdown('startup-rollback');
                try { await lifecycle.teardown(); } catch (error) { failures.push(error); }
                if (failures.length) throw new AggregateError(failures, '[ClientV2] Startup cleanup failed');
            }
        } catch (cleanupError) {
            failure = new AggregateError([failure, cleanupError], '[ClientV2] Startup and rollback failed');
        }
        console.error('[ClientV2] Failed to start application', failure);
        const startupFailure = clientV2StartupOwnership.markFailure(failure);
        dispatchClientV2StartupFailed(runtimeObject, startupFailure);
    }
}

// These handlers and chat support services are renderer-process owners. They
// are installed once outside the retryable per-kernel bootstrap transaction;
// application teardown below disposes every re-creatable kernel/UI resource.
try {
    clientV2StartupOwnership.markStage('chat-dependencies-loading');
    installRendererRuntimeHandlers(clientV2RuntimeObject, document, clientV2BrowserRuntime, {
        getRefreshDirectoryCommand,
        getConnectionSocket: () => clientV2RuntimeManagers.getConnectionSocket(),
        getForumView: () => clientV2ForumView
    });
    installDiagnosticsAndControlSectionHandlers(clientV2RuntimeObject, document, clientV2BrowserRuntime);
    const chatPresentationDependencies = await createChatPresentationDependencies({
        runtimeObject: clientV2RuntimeObject,
        browserRuntime: clientV2BrowserRuntime
    });
    const chatTransportDependencies = await createChatTransportDependencies();
    const chatElectronBridge = createElectronBridge({ electronBridge: clientV2BrowserRuntime.getElectronBridge() });
    const chatServices = initializeChatBootstrap({
        awaitBrowserDownloadOutcome: (url, filename) => chatElectronBridge.awaitBrowserDownloadOutcome(url, filename),
        runtimeObject: clientV2RuntimeObject,
        documentObject: document,
        urlClass: typeof URL === 'function' ? URL : null,
        setTimeoutFn: clientV2BrowserRuntime.scheduleTimeout,
        clearTimeoutFn: clientV2BrowserRuntime.clearScheduledTimeout,
        requestAnimationFrameFn: clientV2BrowserRuntime.requestAnimationFrame,
        cancelAnimationFrameFn: clientV2BrowserRuntime.cancelAnimationFrame,
        webSocketOpenState: clientV2BrowserRuntime.getWebSocketClass().OPEN,
        chatPresentationDependencies,
        chatTransportDependencies,
        authSessionState: clientV2AuthSessionState,
        resolveServerAuthUrl: resolveClientV2ChatServerAuthUrl,
        getActiveVoiceSession,
        getNotificationDeliveryService,
        getClientV2ConversationCryptoManager: () => clientV2RuntimeManagers.getConversationCryptoManager(),
        getClientV2ConversationSendReplyOwner: getConversationSendReplyOwner,
        getClientV2ConversationControlOwner: getConversationControlOwner,
        getClientV2ConversationNavigationOwner: getConversationNavigationOwner,
        getActiveConversationRoomId,
        getSocket: () => clientV2RuntimeManagers.getConnectionSocket(),
        socketGateway,
        socketMessages,
        chatDTO: clientV2Contracts.chatDTO
    });
    void bootstrapClientV2(clientV2RuntimeObject, {
        chatUI: chatServices,
        messageRenderer: chatPresentationDependencies.messageRenderer,
        ReactionsControllerClass: chatPresentationDependencies.ReactionsControllerClass,
        getSyntaxHighlighter: chatPresentationDependencies.getSyntaxHighlighter,
        getToolbarButtons: chatPresentationDependencies.getToolbarButtons,
        getOverType: chatPresentationDependencies.getOverType
    });
} catch (error) {
    console.error('[ClientV2] Failed to load startup dependencies', error);
    const startupFailure = clientV2StartupOwnership.markFailure(error, {
        boundary: error?.boundary || 'client-v2-startup',
        script: error?.script || null
    });
    dispatchClientV2StartupFailed(clientV2RuntimeObject, startupFailure);
}

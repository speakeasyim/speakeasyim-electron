function normalizeClientV2StartupStage(stage) {
    const normalizedStage = typeof stage === 'string' ? stage.trim() : '';
    return normalizedStage || 'unknown';
}

function createClientV2StartupFailure(error, options = {}) {
    return Object.freeze({
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: error?.code || null,
        boundary: options.boundary ?? error?.boundary ?? null,
        script: options.script ?? error?.script ?? null
    });
}

export function createClientV2StartupOwnershipContract() {
    let owned = true;
    let failed = false;
    let failure = null;
    let stage = 'created';

    const getSnapshot = () => Object.freeze({
        source: 'client-v2-startup-ownership-contract',
        owned,
        failed,
        failure,
        stage
    });

    return Object.freeze({
        source: 'client-v2-startup-ownership-contract',
        assertOwned(ownerName) {
            const normalizedOwnerName = typeof ownerName === 'string' && ownerName.trim()
                ? ownerName.trim()
                : 'unknown owner';
            if (owned !== true) {
                throw new Error(`[ClientV2] Startup ownership is required for ${normalizedOwnerName}; stage=${stage}`);
            }
            return true;
        },
        markOwned(nextStage) {
            owned = true;
            failed = false;
            failure = null;
            stage = normalizeClientV2StartupStage(nextStage);
            return getSnapshot();
        },
        markStage(nextStage) {
            stage = normalizeClientV2StartupStage(nextStage);
            return getSnapshot();
        },
        markFailure(error, options = {}) {
            owned = false;
            failed = true;
            stage = normalizeClientV2StartupStage(options.stage || 'failed');
            failure = createClientV2StartupFailure(error, options);
            return failure;
        },
        getSnapshot
    });
}

export function createClientV2LogOutputConfigState(defaultOutputConfig) {
    if (!defaultOutputConfig || typeof defaultOutputConfig !== 'object' || Array.isArray(defaultOutputConfig)) {
        throw new Error('[ClientV2] log output config state requires a default config object');
    }

    const frozenDefaultConfig = Object.freeze({ ...defaultOutputConfig });
    let outputConfig = frozenDefaultConfig;

    const normalizeConfig = (config) => {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new Error('[ClientV2] log output config state requires a config object');
        }
        return Object.freeze({
            ...frozenDefaultConfig,
            ...config
        });
    };

    return Object.freeze({
        source: 'client-v2-log-output-config-state',
        pathClassification: 'client-v2-owned-log-output-config-state',
        getOutputConfig() {
            return outputConfig;
        },
        setOutputConfig(config) {
            outputConfig = normalizeConfig(config);
            return outputConfig;
        },
        getSnapshot() {
            return {
                source: 'client-v2-log-output-config-state',
                pathClassification: 'client-v2-owned-log-output-config-state',
                outputConfig
            };
        }
    });
}

export async function initializeKernelRuntimeManagers(runtimeManagers, options) {
    const { kernel, clientId, chatUI, electronBridge, appLogger, browserRuntime, reusedStores, startupOwnership } = options;
    if (typeof runtimeManagers?.initialize !== 'function') throw new TypeError('[ClientV2] Runtime managers require initialize()');
    if (typeof electronBridge?.getAllPreferences !== 'function' || !electronBridge.raw) throw new TypeError('[ClientV2] Runtime initialization requires the Electron bridge');
    const preferences = await electronBridge.getAllPreferences();
    return await runtimeManagers.initialize(preferences, {
        clientId,
        chatUI,
        electronBridge: electronBridge.raw,
        appLogger,
        browserRuntime,
        serverListStore: reusedStores.serverProfiles.raw,
        captureRuntimeState: kernel.captureRuntimeState,
        authSessionState: kernel.authSessionState,
        screenSharePolicyState: kernel.screenSharePolicyState,
        capabilityGateState: kernel.capabilityGateState,
        screenWatchPreferencesState: kernel.screenWatchPreferencesState,
        logOutputConfigState: kernel.logOutputConfigState,
        roomDirectoryState: kernel.roomDirectoryState,
        notificationDeliveryService: kernel.notificationDeliveryService,
        userVolumeManager: reusedStores.userVolumes.raw,
        getClientV2VoiceState: () => {
            const state = kernel.selectors.getState();
            if (!state?.voice || typeof state.voice !== 'object') {
                throw new Error('[ClientV2] Kernel state is missing the canonical voice slice');
            }
            return state.voice;
        },
        joinVoiceRoomCommand: kernel.commands.joinVoiceRoom,
        leaveVoiceRoomCommand: kernel.commands.leaveVoiceRoom,
        acceptConversationCallCommand: kernel.commands.acceptConversationCall,
        declineConversationCallCommand: kernel.commands.declineConversationCall,
        leaveConversationCallCommand: kernel.commands.leaveConversationCall,
        applyConversationCallTransition: (source, transition, context) => (
            kernel.realtimeMediaEventOwner.applyConversationCallTransition(source, transition, context)
        ),
        joinTextRoom: kernel.conversationNavigationOwner.joinTextRoom,
        ensureOutboxExecutionReady: kernel.ensureOutboxExecutionReady,
        retireRoomConversationState: ({ roomId }) => {
            if (typeof chatUI?.retireRoomStateForRuntimeReset !== 'function') {
                throw new Error('[ClientV2] chat support room retirement is required');
            }
            chatUI.retireRoomStateForRuntimeReset({ roomId });
            kernel.conversationHistoryOwner.retireRoomStateForRuntimeReset({ roomId });
        },
        selectServerProfileCommand: kernel.commands.selectServerProfile,
        restorePersistedSessionCommand: kernel.commands.restorePersistedSession,
        loginCommand: kernel.commands.login,
        verifyTwoFactorCommand: kernel.commands.verifyTwoFactor,
        sendTwoFactorOtpCommand: kernel.commands.sendTwoFactorOtp,
        enrollTwoFactorCommand: kernel.commands.enrollTwoFactor,
        confirmTwoFactorEnrollmentCommand: kernel.commands.confirmTwoFactorEnrollment,
        disableTwoFactorCommand: kernel.commands.disableTwoFactor,
        ensureVerifiedSessionCommand: kernel.commands.ensureVerifiedSession,
        registerAccountCommand: kernel.commands.registerAccount,
        completeDesktopSocialSessionCommand: kernel.commands.completeDesktopSocialSession,
        logoutCommand: kernel.commands.logout,
        startupOwnership
    });
}

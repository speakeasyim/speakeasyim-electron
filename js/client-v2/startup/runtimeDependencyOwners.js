import { ServerSidebarManager } from '../../server/ServerSidebarManager.js';
import { SettingsPanelManager } from '../../ui/SettingsPanelManager.js';
import { TabManager } from '../../ui/TabManager.js';
import { ThemeManager } from '../../ui/ThemeManager.js';
import { PreferencesManager } from '../../ui/PreferencesManager.js';
import { AppUpdateController } from '../../ui/AppUpdateController.js';
import { DragDropManager } from '../../ui/DragDropManager.js';
import { ContextMenuManager } from '../../ui/ContextMenuManager.js';
import { ScreenSharePopoutMenuController } from '../../ui/ScreenSharePopoutMenuController.js';
import { AuthenticatedAssetPath } from '../../utils/AuthenticatedAssetPath.js';
import { RemoteStreamManager } from '../../ui/RemoteStreamManager.js';
import { MuteManager } from '../../audio/MuteManager.js';
import { PushToTalkManager } from '../../audio/PushToTalkManager.js';
import { AudioDeviceManager } from '../../audio/AudioDeviceManager.js';
import { LoopbackManager } from '../../audio/LoopbackManager.js';
import { UserVolumeManager } from '../../audio/UserVolumeManager.js';
import { MicProcessingConfig } from '../../audio/MicProcessingConfig.js';
import { MicProcessingPipeline } from '../../audio/MicProcessingPipeline.js';
import { SharedMicManager } from '../../audio/SharedMicManager.js';
import { ScreenShareWatcherUXManager } from '../../room/ScreenShareWatcherUXManager.js';
import { MultiRoomManager } from '../../room/MultiRoomManager.js';
import { ServerMediaStatsOwner } from '../../room/ServerMediaStatsOwner.js';
import { WorkerRenderManager } from '../../mediasoup/ui/WorkerRenderManager.js';
import { ScreenWatchRenderer } from '../../mediasoup/ui/ScreenWatchRenderer.js';
import { ScreenWatchManager } from '../../mediasoup/ui/ScreenWatchManager.js';
import { WebcamControlManager } from '../../mediasoup/ui/WebcamControlManager.js';
import { CallManager } from '../../call/CallManager.js';
import { ScreenShareModal } from '../../ui/ScreenShareModal.js';
import { CaptureSourceManager } from '../../capture/CaptureSourceManager.js';
import { CaptureControlManager } from '../../capture/CaptureControlManager.js';
import { CaptureProviderLifecycleOwner } from '../../capture/CaptureProviderLifecycleOwner.js';
import * as ScreenShareEncodingConfig from '../../capture/ScreenShareEncodingConfig.js';
import { LogConfigManager } from '../../logging/LogConfigManager.js';
import { TelemetryCollector } from '../../capture/TelemetryCollector.js';
import { PeerUIManager } from '../../mediasoup/ui/PeerUIManager.js';
import { RoomUIManager } from '../../mediasoup/ui/RoomUIManager.js';
import { RenderedRoomOwner } from '../../mediasoup/ui/RenderedRoomOwner.js';
import {
    getActiveVoiceSession,
    getMultiRoomManager as getMediaMultiRoomManager
} from '../../mediasoup/mediaRuntimeManagers.js';
import { isExpectedPreconditionError } from '../shared/preconditionErrorCodes.js';

export const CLIENT_V2_USER_VOLUME_MANAGER_SOURCE = 'client-v2-user-volume-manager';

export function createShellOwner() {
    return Object.freeze({
        source: 'client-v2-shell-owner',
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
    });
}

export function createMediaEngineOwner() {
    return Object.freeze({
        source: 'client-v2-media-engine-owner',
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
    });
}

export function createCaptureOwner() {
    return Object.freeze({
        source: 'client-v2-capture-owner',
        ScreenShareModal,
        CaptureSourceManager,
        CaptureControlManager,
        CaptureProviderLifecycleOwner,
        ScreenShareEncodingConfig
    });
}

export function createDiagnosticsOwner() {
    return Object.freeze({
        source: 'client-v2-diagnostics-owner',
        LogConfigManager,
        TelemetryCollector,
        PeerUIManager,
        RoomUIManager,
        RenderedRoomOwner
    });
}

export function resolveRuntimeMultiRoomManager() {
    return getMediaMultiRoomManager();
}

export function resolveConnectionSocket(connectionManager) {
    return connectionManager?.socket || null;
}

export function requireRuntimeManager(manager, managerName) {
    if (!manager) {
        throw new Error(`[ClientV2RuntimeManagers] ${managerName} is required`);
    }
    return manager;
}

export function requireRuntimeManagerFunction(manager, managerName, functionName) {
    if (typeof manager?.[functionName] !== 'function') {
        throw new Error(`[ClientV2RuntimeManagers] ${managerName} requires ${functionName}()`);
    }
    return manager[functionName];
}

export function validateRuntimeWebSocketStates(webSocketStates) {
    if (
        !webSocketStates
        || typeof webSocketStates.CONNECTING !== 'number'
        || typeof webSocketStates.OPEN !== 'number'
        || typeof webSocketStates.CLOSING !== 'number'
        || typeof webSocketStates.CLOSED !== 'number'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Session runtime snapshot requires WebSocket state constants');
    }
}

export function createWebSocketReadyStates(webSocketClass) {
    const readyStates = {
        connecting: webSocketClass?.CONNECTING,
        open: webSocketClass?.OPEN,
        closing: webSocketClass?.CLOSING,
        closed: webSocketClass?.CLOSED
    };
    for (const [stateName, stateValue] of Object.entries(readyStates)) {
        if (typeof stateValue !== 'number') {
            throw new Error(`[ClientV2RuntimeManagers] browser runtime WebSocket.${stateName} state is unavailable`);
        }
    }
    return Object.freeze(readyStates);
}

export function hasElectronCaptureBridge(electronBridge) {
    if (!electronBridge) {
        return false;
    }
    if (electronBridge.nativeSender) {
        return true;
    }
    if (electronBridge.desktopCapturer) {
        return true;
    }
    return Boolean(electronBridge.getDesktopSources);
}

export function resolveActiveVoiceSessionFromChangeEvent(event) {
    if (event?.detail?.activeVoiceSession) {
        return event.detail.activeVoiceSession;
    }
    return getActiveVoiceSession();
}

export function resolveActiveVoiceSessionRoomId(activeVoiceSession) {
    if (activeVoiceSession?.roomId) {
        return (activeVoiceSession.roomId);
    }
    return '';
}

export function resolvePreferredAuthDisplayName(user, fallback = 'Anonymous') {
    const displayName = typeof user?.displayName === 'string' ? user.displayName.trim() : '';
    if (displayName) {
        return displayName;
    }

    const name = typeof user?.name === 'string' ? user.name.trim() : '';
    if (name) {
        return name;
    }

    return fallback;
}

export function validateClientV2CaptureRuntimeState(captureRuntimeState) {
    if (
        !captureRuntimeState
        || captureRuntimeState.source !== 'client-v2-capture-runtime-state'
        || typeof captureRuntimeState.getStream !== 'function'
        || typeof captureRuntimeState.setStream !== 'function'
        || typeof captureRuntimeState.clearStream !== 'function'
        || typeof captureRuntimeState.getPreviewPaused !== 'function'
        || typeof captureRuntimeState.setPreviewPaused !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 capture runtime state is required');
    }
    return captureRuntimeState;
}

export function validateClientV2AuthSessionState(authSessionState) {
    if (
        !authSessionState
        || authSessionState.source !== 'client-v2-auth-session-state'
        || typeof authSessionState.getCurrentUser !== 'function'
        || typeof authSessionState.getCurrentUserId !== 'function'
        || typeof authSessionState.getAuthToken !== 'function'
        || typeof authSessionState.setSession !== 'function'
        || typeof authSessionState.setAuthContext !== 'function'
        || typeof authSessionState.clearSession !== 'function'
        || typeof authSessionState.isSignOutInFlight !== 'function'
        || typeof authSessionState.subscribe !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 auth session state is required');
    }
    return authSessionState;
}

export function validateClientV2ScreenSharePolicyState(screenSharePolicyState) {
    if (
        !screenSharePolicyState
        || screenSharePolicyState.source !== 'client-v2-screen-share-policy-state'
        || typeof screenSharePolicyState.getFeatureFlags !== 'function'
        || typeof screenSharePolicyState.setFeatureFlags !== 'function'
        || typeof screenSharePolicyState.mergeFeatureFlags !== 'function'
        || typeof screenSharePolicyState.getScreenSharePolicy !== 'function'
        || typeof screenSharePolicyState.setScreenSharePolicy !== 'function'
        || typeof screenSharePolicyState.applyScreenSharePolicy !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 screen share policy state is required');
    }
    return screenSharePolicyState;
}

export function validateClientV2CapabilityGateState(capabilityGateState) {
    if (
        !capabilityGateState
        || capabilityGateState.source !== 'client-v2-capability-gate-state'
        || typeof capabilityGateState.applyCapabilityGates !== 'function'
        || typeof capabilityGateState.getSnapshot !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 capability gate state is required');
    }
    return capabilityGateState;
}

export function validateClientV2ScreenWatchPreferencesState(screenWatchPreferencesState) {
    if (
        !screenWatchPreferencesState
        || screenWatchPreferencesState.source !== 'client-v2-screen-watch-preferences-state'
        || typeof screenWatchPreferencesState.isHiddenVideoDiagnosticsEnabled !== 'function'
        || typeof screenWatchPreferencesState.setHiddenVideoDiagnosticsEnabled !== 'function'
        || typeof screenWatchPreferencesState.getScreenShareReceiveRenderingMode !== 'function'
        || typeof screenWatchPreferencesState.setScreenShareReceiveRenderingMode !== 'function'
        || typeof screenWatchPreferencesState.isScreenShareWorkerRenderingEnabled !== 'function'
        || typeof screenWatchPreferencesState.setStreamQualityPreferences !== 'function'
        || typeof screenWatchPreferencesState.getScreenShareReceiveQuality !== 'function'
        || typeof screenWatchPreferencesState.setScreenShareReceiveQuality !== 'function'
        || typeof screenWatchPreferencesState.getScreenShareReceiveFps !== 'function'
        || typeof screenWatchPreferencesState.setScreenShareReceiveFps !== 'function'
        || typeof screenWatchPreferencesState.getDefaultRequestedVideoLayers !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 screen-watch preferences state is required');
    }
    return screenWatchPreferencesState;
}

export function validateClientV2LogOutputConfigState(logOutputConfigState) {
    if (
        !logOutputConfigState
        || logOutputConfigState.source !== 'client-v2-log-output-config-state'
        || typeof logOutputConfigState.getOutputConfig !== 'function'
        || typeof logOutputConfigState.setOutputConfig !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 log output config state is required');
    }
    return logOutputConfigState;
}

export function validateClientV2RoomDirectoryState(roomDirectoryState) {
    if (
        !roomDirectoryState
        || roomDirectoryState.source !== 'client-v2-room-directory-state'
        || typeof roomDirectoryState.getRoomsData !== 'function'
        || typeof roomDirectoryState.setRoomsData !== 'function'
        || typeof roomDirectoryState.getRemovedRooms !== 'function'
        || typeof roomDirectoryState.setRemovedRooms !== 'function'
        || typeof roomDirectoryState.getClassificationRefusedRooms !== 'function'
        || typeof roomDirectoryState.setClassificationRefusedRooms !== 'function'
        || typeof roomDirectoryState.reset !== 'function'
        || typeof roomDirectoryState.getPendingTextRoomsToAutoJoin !== 'function'
        || typeof roomDirectoryState.setPendingTextRoomsToAutoJoin !== 'function'
        || typeof roomDirectoryState.clearPendingTextRoomsToAutoJoin !== 'function'
        || typeof roomDirectoryState.getRoomType !== 'function'
        || typeof roomDirectoryState.getAllRoomTypes !== 'function'
        || typeof roomDirectoryState.getSnapshot !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 room directory state is required');
    }
    return roomDirectoryState;
}

export function validateClientV2NotificationDeliveryService(notificationDeliveryService) {
    if (
        !notificationDeliveryService
        || notificationDeliveryService.source !== 'client-v2-notification-delivery-service'
        || typeof notificationDeliveryService.play !== 'function'
        || typeof notificationDeliveryService.getDiagnostics !== 'function'
        || typeof notificationDeliveryService.notify !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 notification delivery service is required');
    }
    return notificationDeliveryService;
}

export function validateClientV2UserVolumeManager(userVolumeManager) {
    if (
        !userVolumeManager
        || userVolumeManager.source !== CLIENT_V2_USER_VOLUME_MANAGER_SOURCE
        || typeof userVolumeManager.getAllVolumeSettings !== 'function'
        || typeof userVolumeManager.setUserVolume !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 userVolumeManager dependency is required');
    }
    return userVolumeManager;
}

export function validateClientV2StartupOwnership(startupOwnership) {
    if (
        !startupOwnership
        || startupOwnership.source !== 'client-v2-startup-ownership-contract'
        || typeof startupOwnership.assertOwned !== 'function'
    ) {
        throw new Error('[ClientV2RuntimeManagers] Client V2 startup ownership contract is required');
    }
    return startupOwnership;
}

export function validateClientV2VoiceStateSelector(getClientV2VoiceState) {
    if (typeof getClientV2VoiceState !== 'function') {
        throw new Error('[ClientV2RuntimeManagers] Client V2 voice state selector dependency is required');
    }
    return getClientV2VoiceState;
}

export function validateClientV2Command(command, commandName) {
    if (typeof command !== 'function') {
        throw new Error(`[ClientV2RuntimeManagers] Client V2 ${commandName} command dependency is required`);
    }
    return command;
}

const ROOM_RUNTIME_CONTEXT_SOURCE = 'client-v2-room-runtime-context';

let clientV2RoomRuntimeContext = null;
let clientV2ScreenSharePolicyState = null;
let clientV2CapabilityGateState = null;
let clientV2ScreenWatchPreferencesState = null;
let clientV2AuthSessionState = null;
let clientV2RoomDirectoryState = null;
let clientV2SelectedAudioOutputState = null;

function validateRoomRuntimeContext(roomRuntimeContext) {
    if (
        !roomRuntimeContext
        || roomRuntimeContext.source !== ROOM_RUNTIME_CONTEXT_SOURCE
        || !roomRuntimeContext.logger
        || typeof roomRuntimeContext.logger !== 'object'
    ) {
        throw new Error('[RoomRuntimeState] Client V2 room runtime context is required');
    }

    const requiredFunctions = [
        'getElectronBridge',
        'getConnectionSocket',
        'getConnectionGeneration',
        'getClientId',
        'getSocketIngressDispatcher',
        'getUserVolumeManager',
        'getActiveServerProfileId',
        'getMediaEncryptionManager',
        'getMediaTransformController',
        'getSharedMicManager',
        'getLoopbackManager',
        'getPeerUIManager',
        'getRoomDirectoryManager',
        'getRenderedRoomOwner',
        'getTabManager',
        'getChatUI',
        'getDiagnosticsPanel',
        'getCaptureProviderLifecycleOwner',
        'getMuteManager',
        'dispatchGlobalEvent',
        'addGlobalEventListener',
        'removeGlobalEventListener',
        'createCustomEvent',
        'isSocketOpen'
    ];
    for (const functionName of requiredFunctions) {
        if (typeof roomRuntimeContext[functionName] !== 'function') {
            throw new Error(`[RoomRuntimeState] Room runtime context requires ${functionName}`);
        }
    }
}

export function attachRoomRuntimeContext(roomRuntimeContext) {
    validateRoomRuntimeContext(roomRuntimeContext);
    clientV2RoomRuntimeContext = roomRuntimeContext;
    return clientV2RoomRuntimeContext;
}

export function detachRoomRuntimeContext(expectedContext) {
    if (clientV2RoomRuntimeContext === expectedContext) {
        clientV2RoomRuntimeContext = null;
    }
}

export function getRoomRuntimeContext() {
    validateRoomRuntimeContext(clientV2RoomRuntimeContext);
    return clientV2RoomRuntimeContext;
}

function validateClientV2AuthSessionState(authSessionState) {
    if (
        !authSessionState
        || authSessionState.source !== 'client-v2-auth-session-state'
        || typeof authSessionState.getCurrentUser !== 'function'
    ) {
        throw new Error('[RoomRuntimeState] Client V2 auth session state is required');
    }
}

export function attachAuthSessionState(authSessionState) {
    validateClientV2AuthSessionState(authSessionState);
    clientV2AuthSessionState = authSessionState;
}

export function getCurrentAuthenticatedUser() {
    validateClientV2AuthSessionState(clientV2AuthSessionState);
    return clientV2AuthSessionState.getCurrentUser();
}

function validateClientV2SelectedAudioOutputState(selectedAudioOutputState) {
    if (
        !selectedAudioOutputState
        || selectedAudioOutputState.source !== 'client-v2-selected-audio-output-state'
        || typeof selectedAudioOutputState.getDeviceId !== 'function'
        || typeof selectedAudioOutputState.setDeviceId !== 'function'
    ) {
        throw new Error('[RoomRuntimeState] Client V2 selected audio output state is required');
    }
}

export function attachSelectedAudioOutputState(selectedAudioOutputState) {
    validateClientV2SelectedAudioOutputState(selectedAudioOutputState);
    clientV2SelectedAudioOutputState = selectedAudioOutputState;
}

export function getSelectedAudioOutputState() {
    validateClientV2SelectedAudioOutputState(clientV2SelectedAudioOutputState);
    return clientV2SelectedAudioOutputState;
}

export function getSelectedAudioOutputDeviceId() {
    validateClientV2SelectedAudioOutputState(clientV2SelectedAudioOutputState);
    return clientV2SelectedAudioOutputState.getDeviceId();
}

export function setSelectedAudioOutputDeviceId(deviceId) {
    validateClientV2SelectedAudioOutputState(clientV2SelectedAudioOutputState);
    return clientV2SelectedAudioOutputState.setDeviceId(deviceId);
}

function validateClientV2ScreenSharePolicyState(screenSharePolicyState) {
    if (
        !screenSharePolicyState
        || screenSharePolicyState.source !== 'client-v2-screen-share-policy-state'
        || typeof screenSharePolicyState.applyScreenSharePolicy !== 'function'
    ) {
        throw new Error('[RoomRuntimeState] Client V2 screen share policy state is required');
    }
}

export function attachScreenSharePolicyState(screenSharePolicyState) {
    validateClientV2ScreenSharePolicyState(screenSharePolicyState);
    clientV2ScreenSharePolicyState = screenSharePolicyState;
}

export function getClientV2ScreenSharePolicyState() {
    validateClientV2ScreenSharePolicyState(clientV2ScreenSharePolicyState);
    return clientV2ScreenSharePolicyState;
}

function validateClientV2CapabilityGateState(capabilityGateState) {
    if (
        !capabilityGateState
        || capabilityGateState.source !== 'client-v2-capability-gate-state'
        || typeof capabilityGateState.applyCapabilityGates !== 'function'
    ) {
        throw new Error('[RoomRuntimeState] Client V2 capability gate state is required');
    }
}

export function attachCapabilityGateState(capabilityGateState) {
    validateClientV2CapabilityGateState(capabilityGateState);
    clientV2CapabilityGateState = capabilityGateState;
}

export function getClientV2CapabilityGateState() {
    validateClientV2CapabilityGateState(clientV2CapabilityGateState);
    return clientV2CapabilityGateState;
}

function validateClientV2ScreenWatchPreferencesState(screenWatchPreferencesState) {
    if (
        !screenWatchPreferencesState
        || screenWatchPreferencesState.source !== 'client-v2-screen-watch-preferences-state'
        || typeof screenWatchPreferencesState.isHiddenVideoDiagnosticsEnabled !== 'function'
        || typeof screenWatchPreferencesState.isScreenShareWorkerRenderingEnabled !== 'function'
    ) {
        throw new Error('[RoomRuntimeState] Client V2 screen-watch preferences state is required');
    }
}

export function attachScreenWatchPreferencesState(screenWatchPreferencesState) {
    validateClientV2ScreenWatchPreferencesState(screenWatchPreferencesState);
    clientV2ScreenWatchPreferencesState = screenWatchPreferencesState;
}

export function getClientV2ScreenWatchPreferencesState() {
    validateClientV2ScreenWatchPreferencesState(clientV2ScreenWatchPreferencesState);
    return clientV2ScreenWatchPreferencesState;
}

function validateClientV2RoomDirectoryState(roomDirectoryState) {
    if (
        !roomDirectoryState
        || roomDirectoryState.source !== 'client-v2-room-directory-state'
        || typeof roomDirectoryState.findRoomById !== 'function'
        || typeof roomDirectoryState.getRoomType !== 'function'
    ) {
        throw new Error('[RoomRuntimeState] Client V2 room directory state is required');
    }
}

export function attachRoomDirectoryState(roomDirectoryState) {
    validateClientV2RoomDirectoryState(roomDirectoryState);
    clientV2RoomDirectoryState = roomDirectoryState;
}

export function getClientV2RoomDirectoryState() {
    validateClientV2RoomDirectoryState(clientV2RoomDirectoryState);
    return clientV2RoomDirectoryState;
}

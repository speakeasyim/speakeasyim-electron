import { createUserByIdRecord } from '../appStore/internal.js';
import { normalizeRuntimeString, cloneRuntimeState } from './runtimeStatePrimitives.js';
import {
    normalizeRuntimeUser,
    normalizeRuntimeRoom,
    buildRuntimeUsersState,
    buildRuntimeConversationState,
    normalizeRuntimeVoiceState,
    normalizeRuntimeScreenSharesState
} from './runtimeStateProjection.js';

const runtimeSyncWrappedMethods = new WeakSet();

function wrapRuntimeSyncManagerMethod(target, methodName, invoke) {
    const originalMethod = target?.[methodName];
    if (typeof originalMethod !== 'function' || runtimeSyncWrappedMethods.has(originalMethod)) {
        return false;
    }

    const wrappedMethod = function wrappedRuntimeSyncMethod(...args) {
        return invoke.call(this, originalMethod, args);
    };

    runtimeSyncWrappedMethods.add(wrappedMethod);
    target[methodName] = wrappedMethod;
    return true;
}

function validateRuntimeSyncRoomDirectoryState(roomDirectoryState) {
    if (
        !roomDirectoryState
        || roomDirectoryState.source !== 'client-v2-room-directory-state'
        || typeof roomDirectoryState.getRoomsData !== 'function'
        || typeof roomDirectoryState.getRemovedRooms !== 'function'
        || typeof roomDirectoryState.setRemovedRooms !== 'function'
        || typeof roomDirectoryState.getClassificationRefusedRooms !== 'function'
    ) {
        throw new Error('[ClientV2] Runtime sync requires Client V2 room directory state');
    }
}

function validateRuntimeSyncAuthSessionState(authSessionState) {
    if (
        !authSessionState
        || authSessionState.source !== 'client-v2-auth-session-state'
        || typeof authSessionState.subscribe !== 'function'
    ) {
        throw new Error('[ClientV2] Runtime sync requires Client V2 auth session state');
    }
}

function validateRuntimeSyncManagers(runtimeManagers) {
    const requiredMethods = [
        'getRoomDirectoryManager',
        'getRenderedRoomOwner',
        'getSocketIngressDispatcher',
        'getChatUI',
        'getServerSidebarManager',
        'getActiveVoiceSession',
        'getCallManager',
        'getCaptureControlManager',
        'getCaptureProviderLifecycleOwner',
        'getScreenWatchManager',
        'getMultiRoomManager',
        'getRealtimeSession',
        'getSessionRuntimeSnapshot',
        'attachSessionRuntimeObservers'
    ];
    if (!runtimeManagers || typeof runtimeManagers !== 'object' || Array.isArray(runtimeManagers)) {
        throw new Error('[ClientV2] Runtime sync requires runtime manager access');
    }
    for (const methodName of requiredMethods) {
        if (typeof runtimeManagers[methodName] !== 'function') {
            throw new Error(`[ClientV2] Runtime manager access is missing ${methodName}`);
        }
    }
}

function validateRuntimeSyncWebSocketClass(webSocketClass) {
    if (
        !webSocketClass
        || typeof webSocketClass.OPEN !== 'number'
        || typeof webSocketClass.CONNECTING !== 'number'
        || typeof webSocketClass.CLOSING !== 'number'
        || typeof webSocketClass.CLOSED !== 'number'
    ) {
        throw new Error('[ClientV2] Runtime sync requires WebSocket constructor dependency');
    }
}

export function createRuntimeSyncCoordinator(options = {}) {
    const roomDirectoryState = options.roomDirectoryState;
    const authSessionState = options.authSessionState;
    const runtimeManagers = options.runtimeManagers;
    const webSocketClass = options.webSocketClass;
    const getClientId = options.getClientId;
    const reportRuntimeInvariantViolation = options.reportRuntimeInvariantViolation;
    validateRuntimeSyncRoomDirectoryState(roomDirectoryState);
    validateRuntimeSyncAuthSessionState(authSessionState);
    validateRuntimeSyncManagers(runtimeManagers);
    validateRuntimeSyncWebSocketClass(webSocketClass);
    if (typeof getClientId !== 'function') {
        throw new Error('[ClientV2] Runtime sync requires getClientId dependency');
    }
    if (typeof reportRuntimeInvariantViolation !== 'function') {
        throw new Error('[ClientV2] Runtime sync requires reportRuntimeInvariantViolation dependency');
    }
    const observed = {
        runtimeReadyAt: null,
        lastWelcomeAt: null,
        lastRoomsLoadedAt: null,
        lastRoomsHydratedAt: null
    };
    const bindings = {
        roomDirectoryManager: null,
        renderedRoomOwner: null,
        chatUI: null,
        realtimeSession: null,
        captureProviderLifecycleOwner: null,
        screenWatchManager: null
    };
    let lastRuntimeState = null;
    let roomDirectoryManagerCleanup = null;
    let renderedRoomOwnerCleanup = null;
    let screenWatchManagerCleanup = null;
    let captureProviderLifecycleCleanup = null;
    let realtimeSessionCleanup = null;
    const subscribers = new Set();

    function getManagers() {
        return {
            roomDirectoryManager: runtimeManagers.getRoomDirectoryManager() || null,
            renderedRoomOwner: runtimeManagers.getRenderedRoomOwner() || null,
            socketIngressDispatcher: runtimeManagers.getSocketIngressDispatcher() || null,
            chatUI: runtimeManagers.getChatUI() || null,
            serverSidebarManager: runtimeManagers.getServerSidebarManager() || null,
            activeVoiceSession: runtimeManagers.getActiveVoiceSession() || null,
            realtimeSession: runtimeManagers.getRealtimeSession(),
            callManager: runtimeManagers.getCallManager() || null,
            captureControlManager: runtimeManagers.getCaptureControlManager() || null,
            captureProviderLifecycleOwner: runtimeManagers.getCaptureProviderLifecycleOwner() || null,
            screenWatchManager: runtimeManagers.getScreenWatchManager() || null,
            multiRoomManager: runtimeManagers.getMultiRoomManager() || null
        };
    }

    function getSessionRuntimeSnapshot() {
        return runtimeManagers.getSessionRuntimeSnapshot({
            webSocketStates: {
                CONNECTING: webSocketClass.CONNECTING,
                OPEN: webSocketClass.OPEN,
                CLOSING: webSocketClass.CLOSING,
                CLOSED: webSocketClass.CLOSED
            },
            lastWelcomeAt: observed.lastWelcomeAt,
            lastRoomsLoadedAt: observed.lastRoomsLoadedAt
        });
    }

    function buildRuntimeState() {
        const managers = getManagers();
        const sessionSnapshot = getSessionRuntimeSnapshot();
        const runtimeReady = observed.runtimeReadyAt !== null;

        const connectionStatus = sessionSnapshot.connectionStatus;
        const currentUser = normalizeRuntimeUser(sessionSnapshot.currentUser);
        const authStatus = currentUser ? 'authenticated' : (sessionSnapshot.authSessionOwnerAvailable ? 'login-required' : 'unknown');
        const rawRooms = roomDirectoryState.getRoomsData();
        const connected = connectionStatus === 'connected';
        const rooms = connected
            ? rawRooms.map(normalizeRuntimeRoom)
            : [];
        const users = connected
            ? buildRuntimeUsersState({
                rooms,
                currentUser
            })
            : {
                byId: createUserByIdRecord(),
                allIds: [],
                loaded: false,
                source: 'runtime-sync:directory'
            };

        const activeRoomId = (managers.chatUI?.currentRoomId) || null;
        const conversations = buildRuntimeConversationState(rooms, activeRoomId);

        return {
            ready: Boolean(
                runtimeReady &&
                sessionSnapshot.connectionSocketOwnerAvailable &&
                sessionSnapshot.authSessionOwnerAvailable &&
                managers.roomDirectoryManager &&
                managers.renderedRoomOwner
            ),
            runtimeReady,
            runtimeReadyAt: observed.runtimeReadyAt,
            managers: {
                connectionSocketOwner: sessionSnapshot.connectionSocketOwnerAvailable === true,
                authSessionOwner: sessionSnapshot.authSessionOwnerAvailable === true,
                roomDirectoryManager: !!managers.roomDirectoryManager,
                renderedRoomOwner: !!managers.renderedRoomOwner,
                socketIngressDispatcher: !!managers.socketIngressDispatcher,
                chatUI: !!managers.chatUI,
                serverSidebarManager: !!managers.serverSidebarManager,
                activeVoiceSession: !!managers.activeVoiceSession,
                callManager: !!managers.callManager,
                captureControlManager: !!managers.captureControlManager,
                screenWatchManager: !!managers.screenWatchManager,
                multiRoomManager: !!managers.multiRoomManager
            },
            session: {
                connectionStatus,
                authStatus,
                currentUser,
                serverUrl: sessionSnapshot.serverUrl,
                clientId: normalizeRuntimeString(getClientId()),
                socketReadyState: sessionSnapshot.socketReadyState,
                lastWelcomeAt: observed.lastWelcomeAt
            },
            directory: {
                rooms,
                removedRooms: connected ? roomDirectoryState.getRemovedRooms() : [],
                classificationRefusedRooms: connected ? roomDirectoryState.getClassificationRefusedRooms() : [],
                directMessages: [],
                lastListedAt: connected ? observed.lastRoomsLoadedAt : null,
                lastHydratedAt: connected
                    ? (observed.lastRoomsHydratedAt ?? observed.lastRoomsLoadedAt)
                    : null
            },
            users,
            conversations,
            voice: normalizeRuntimeVoiceState(managers.activeVoiceSession, managers.realtimeSession ? managers.realtimeSession.getRetirements() : []),
            screenShares: normalizeRuntimeScreenSharesState(
                managers.captureProviderLifecycleOwner,
                managers.screenWatchManager
            )
        };
    }

    function emit(eventName = 'runtime-state-updated') {
        const nextRuntimeState = buildRuntimeState();
        const voiceFault = nextRuntimeState.voice.fault;
        if (voiceFault?.source === 'runtime-projection' && voiceFault.message !== lastRuntimeState?.voice.fault?.message) {
            reportRuntimeInvariantViolation(voiceFault);
        }
        lastRuntimeState = nextRuntimeState;
        const clonedRuntimeState = cloneRuntimeState(nextRuntimeState);

        for (const subscriber of subscribers) {
            subscriber(clonedRuntimeState, eventName);
        }
    }

    function bindRoomDirectoryManager(roomDirectoryManager) {
        if (bindings.roomDirectoryManager === roomDirectoryManager) {
            return;
        }

        roomDirectoryManagerCleanup?.();
        roomDirectoryManagerCleanup = null;
        bindings.roomDirectoryManager = roomDirectoryManager ?? null;

        if (!roomDirectoryManager || typeof roomDirectoryManager.on !== 'function' || typeof roomDirectoryManager.off !== 'function') {
            return;
        }

        const handleRoomsLoaded = () => {
            observed.lastRoomsLoadedAt = Date.now();
            emit('client-v2-rooms-listed');
        };
        const handleRoomsLoadError = () => {
            emit();
        };

        roomDirectoryManager.on('roomsLoaded', handleRoomsLoaded);
        roomDirectoryManager.on('roomsLoadError', handleRoomsLoadError);

        roomDirectoryManagerCleanup = () => {
            roomDirectoryManager.off('roomsLoaded', handleRoomsLoaded);
            roomDirectoryManager.off('roomsLoadError', handleRoomsLoadError);
        };
    }

    function bindRenderedRoomOwner(renderedRoomOwner) {
        if (bindings.renderedRoomOwner === renderedRoomOwner) {
            return;
        }

        renderedRoomOwnerCleanup?.();
        renderedRoomOwnerCleanup = null;
        bindings.renderedRoomOwner = renderedRoomOwner ?? null;
        if (!renderedRoomOwner || typeof renderedRoomOwner.on !== 'function' || typeof renderedRoomOwner.off !== 'function') {
            return;
        }

        const handleRoomUpdated = () => {
            emit('client-v2-room-updated');
        };
        renderedRoomOwner.on('roomUpdated', handleRoomUpdated);
        renderedRoomOwnerCleanup = () => {
            renderedRoomOwner.off('roomUpdated', handleRoomUpdated);
        };
    }

    function bindChatUI(chatUI) {
        if (bindings.chatUI === chatUI) {
            return;
        }

        bindings.chatUI = chatUI ?? null;
        emit('client-v2-conversation-runtime-sync-bound');
    }


    function bindRealtimeSession(realtimeSession) {
        if (bindings.realtimeSession === realtimeSession) return;
        realtimeSessionCleanup?.();
        realtimeSessionCleanup = null;
        bindings.realtimeSession = realtimeSession;
        if (!realtimeSession) return;
        realtimeSessionCleanup = realtimeSession.subscribeLifecycle(() => {
            emit('client-v2-voice-lifecycle-updated');
        });
    }

    function bindCaptureProviderLifecycleOwner(captureProviderLifecycleOwner) {
        if (bindings.captureProviderLifecycleOwner === captureProviderLifecycleOwner) {
            return;
        }

        captureProviderLifecycleCleanup?.();
        captureProviderLifecycleCleanup = null;
        bindings.captureProviderLifecycleOwner = captureProviderLifecycleOwner ?? null;
        if (!captureProviderLifecycleOwner) {
            return;
        }

        captureProviderLifecycleCleanup = captureProviderLifecycleOwner.subscribeLifecycle(() => {
            emit('client-v2-local-screen-share-updated');
        });
    }

    function bindScreenWatchManager(screenWatchManager) {
        if (bindings.screenWatchManager === screenWatchManager) {
            return;
        }

        screenWatchManagerCleanup?.();
        screenWatchManagerCleanup = null;
        bindings.screenWatchManager = screenWatchManager ?? null;
        if (!screenWatchManager) {
            return;
        }

        const emitScreenWatchUpdated = () => {
            emit('client-v2-screen-watch-updated');
        };

        if (typeof screenWatchManager.on === 'function' && typeof screenWatchManager.off === 'function') {
            screenWatchManager.on('screenWatchUpdated', emitScreenWatchUpdated);
            screenWatchManagerCleanup = () => {
                screenWatchManager.off('screenWatchUpdated', emitScreenWatchUpdated);
            };
        }

        for (const methodName of ['watchScreenShare', 'stopWatchingScreenShare', 'stopAllWatchingScreenShares']) {
            wrapRuntimeSyncManagerMethod(screenWatchManager, methodName, function invoke(originalMethod, args) {
                const result = originalMethod.apply(this, args);
                if (result && typeof result.then === 'function') {
                    return result.finally(() => {
                        emitScreenWatchUpdated();
                    });
                }

                emitScreenWatchUpdated();
                return result;
            });
        }
    }

    function attachObservers() {
        const managers = getManagers();

        runtimeManagers.attachSessionRuntimeObservers({
            authSessionState,
            wrapManagerMethod: wrapRuntimeSyncManagerMethod,
            emit,
            onDisconnect: () => {
                observed.lastRoomsLoadedAt = null;
                observed.lastRoomsHydratedAt = null;
            }
        });

        if (managers.socketIngressDispatcher) {
            wrapRuntimeSyncManagerMethod(managers.socketIngressDispatcher, 'handleWelcomeMessage', function invoke(originalMethod, args) {
                const result = originalMethod.apply(this, args);
                if (result && typeof result.then === 'function') {
                    return result.then((value) => {
                        observed.lastWelcomeAt = Date.now();
                        emit('client-v2-welcome-received');
                        return value;
                    });
                }

                observed.lastWelcomeAt = Date.now();
                emit('client-v2-welcome-received');
                return result;
            });
        }

        bindRoomDirectoryManager(managers.roomDirectoryManager);
        bindRenderedRoomOwner(managers.renderedRoomOwner);
        bindChatUI(managers.chatUI);
        bindRealtimeSession(managers.realtimeSession);
        bindCaptureProviderLifecycleOwner(managers.captureProviderLifecycleOwner);
        bindScreenWatchManager(managers.screenWatchManager);
        return buildRuntimeState();
    }

    function markRuntimeReady() {
        observed.runtimeReadyAt = observed.runtimeReadyAt || Date.now();
        attachObservers();
        emit('client-v2-runtime-ready');
        return cloneRuntimeState(lastRuntimeState ?? buildRuntimeState());
    }

    attachObservers();
    emit();

    return Object.freeze({
        subscribe(subscriber) {
            if (typeof subscriber !== 'function') {
                throw new Error('[ClientV2] Runtime sync subscribe requires a function');
            }
            subscribers.add(subscriber);
            return () => {
                subscribers.delete(subscriber);
            };
        },

        markRuntimeReady,

        syncNow() {
            attachObservers();
            emit();
            return cloneRuntimeState(lastRuntimeState ?? buildRuntimeState());
        },

        destroy() {
            subscribers.clear();
            roomDirectoryManagerCleanup?.();
            roomDirectoryManagerCleanup = null;
            renderedRoomOwnerCleanup?.();
            renderedRoomOwnerCleanup = null;
            screenWatchManagerCleanup?.();
            screenWatchManagerCleanup = null;
            realtimeSessionCleanup?.();
            realtimeSessionCleanup = null;
            bindings.realtimeSession = null;
            captureProviderLifecycleCleanup?.();
            captureProviderLifecycleCleanup = null;
            bindings.captureProviderLifecycleOwner = null;
        }
    });
}

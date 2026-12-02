import { normalizePendingPrivateRoomInviteEndedDTO } from '../../../shared/chatDtoContract.mjs';
import { refuseActiveConversationForPendingLink } from '../services/conversationCommandKernel.js';
import { isLocalHistoryConversation } from './appStore/conversationsReducer.js';
import { describeVoiceSessionEnded } from '../shared/commandResultCopy.js';
import { AppStore } from './AppStore.js';
import { createInitialAppState } from './createInitialAppState.js';
import { registerKernelCommands } from './kernel/registerKernelCommands.js';
import { createBootstrapService } from '../services/createBootstrapService.js';
import { createConversationControlOwner } from '../services/createConversationControlOwner.js';
import { createConversationEventOwner } from '../services/createConversationEventOwner.js';
import { createConversationNotificationOwner } from '../services/createConversationNotificationOwner.js';
import { createRoomChatPolicyOwner } from '../services/createRoomChatPolicyOwner.js';
import { createConversationRenderer } from '../services/createConversationRenderer.js';
import { createConversationCallPanel } from '../services/createConversationCallPanel.js';
import { createConversationHistoryOwner } from '../services/createConversationHistoryOwner.js';
import { createConversationNavigationOwner } from '../services/createConversationNavigationOwner.js';
import { createConversationSendReplyOwner } from '../services/createConversationSendReplyOwner.js';
import { createConversationShellOwner } from '../services/createConversationShellOwner.js';
import { createConversationTransport } from '../services/createConversationTransport.js';
import { createConversationMessageAssetService } from '../services/createConversationMessageAssetService.js';
import { createConversationService } from '../services/createConversationService.js';
import { createPrivateConversationBootstrapService } from '../services/createPrivateConversationBootstrapService.js';
import { createActiveVoiceSessionEventOwner } from '../services/createActiveVoiceSessionEventOwner.js';
import { createGhostConsumerEventOwner } from '../services/createGhostConsumerEventOwner.js';
import { createProfileSessionEventOwner } from '../services/createProfileSessionEventOwner.js';
import { createRealtimeMediaEventOwner } from '../services/createRealtimeMediaEventOwner.js';
import { createRealtimeMediaService } from '../services/createRealtimeMediaService.js';
import { createRoomDirectoryEventOwner } from '../services/createRoomDirectoryEventOwner.js';
import { createNotificationDeliveryService } from '../services/createNotificationDeliveryService.js';
import { createSoundboardService } from '../services/createSoundboardService.js';
import { createSessionService } from '../services/createSessionService.js';
import { createSessionSocketOwner } from '../services/createSessionSocketOwner.js';
import { isUnverifiedUserRootChangeError } from '../../e2ee/conversationCrypto/errors.js';
import { isExpectedPreconditionError, isReportedWorkerLossError, ROOM_CLASSIFICATION_REFUSED_CODE, workerLossLogLevel } from '../shared/preconditionErrorCodes.js';
import {
    createCaptureRuntimeState,
    createScreenSharePolicyState,
    createCapabilityGateState,
    createScreenWatchPreferencesState,
    validateLogOutputConfigState,
    validateSelectedAudioOutputState,
    validateAuthSessionState,
    validateRoomDirectoryState
} from './kernel/stateFactories.js';
import { requireDependency } from './kernel/deliveryTrace.js';
import {
    normalizeRuntimeString,
    validateWebSocketClass
} from './kernel/runtimeStatePrimitives.js';
import {
    createPendingRoomOpenAnchorState
} from './kernel/commandGuards.js';
import {
    resolveRuntimeRoomEncryptionMode
} from './kernel/runtimeStateProjection.js';
import { createRuntimeSocketTransport } from './kernel/runtimeSocketTransport.js';
import {
    createRuntimeManagerAccess,
    createSessionEngineAdapters,
    createRealtimeMediaEngineAdapters,
    createConversationCryptoManagerAdapter
} from './kernel/runtimeManagerAdapters.js';
import { createRuntimeSyncCoordinator } from './kernel/runtimeSyncCoordinator.js';
import { createCommandTrace } from './kernel/commandTrace.js';
import { createLifecycleCleanupTransaction } from '../startup/createLifecycleCleanupTransaction.js';

const E2EE_DEVICE_IDENTITY_READY_EVENT = 'e2ee-device-identity-ready';
const E2EE_DEVICE_IDENTITY_FAILED_EVENT = 'e2ee-device-identity-failed';
const E2EE_DEVICE_LINKING_STATE_CHANGED_EVENT = 'e2ee-device-linking-state-changed';
const E2EE_SERVER_PROFILE_READY_EVENT = 'e2ee-server-profile-ready';
const E2EE_SESSION_SIGNED_OUT_EVENT = 'e2ee-session-signed-out';

export function createAppKernel(options = {}) {
    const cleanupTransaction = createLifecycleCleanupTransaction({ label: 'Client V2 app kernel' });
    let cleanupStageSequence = 0;
    const disposers = {
        push(dispose) {
            cleanupTransaction.register(`kernel-stage-${++cleanupStageSequence}`, dispose);
        }
    };
    try {
    // ── 1. Dependencies & adapters ────────────────────────────────────
    requireDependency(options.electronBridge, 'electronBridge');
    requireDependency(options.socketGateway, 'socketGateway');
    requireDependency(options.messageRenderer, 'messageRenderer');
    requireDependency(options.voiceRoomCommands, 'voiceRoomCommands');
    requireDependency(options.socketMessages, 'socketMessages');
    requireDependency(options.runtimeObject, 'runtimeObject');
    if (typeof options.getActiveVoiceSession !== 'function') {
        throw new Error('[ClientV2] App kernel requires getActiveVoiceSession');
    }
    if (typeof options.scheduleTimeout !== 'function') {
        throw new Error('[ClientV2] App kernel requires scheduleTimeout');
    }
    if (typeof options.clearScheduledTimeout !== 'function') {
        throw new Error('[ClientV2] App kernel requires clearScheduledTimeout');
    }
    if (!options.browserRuntime || typeof options.browserRuntime !== 'object') {
        throw new Error('[ClientV2] App kernel requires browserRuntime');
    }

    const runtimeObject = options.runtimeObject;
    const browserRuntime = options.browserRuntime;
    for (const methodName of ['createCustomEvent', 'dispatchEvent', 'addEventListener', 'removeEventListener', 'createAbortController', 'showAlert']) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] App kernel browserRuntime requires ${methodName}()`);
        }
    }
    const scheduleTimeout = options.scheduleTimeout;
    const clearScheduledTimeout = options.clearScheduledTimeout;
    const getActiveVoiceSession = options.getActiveVoiceSession;
    const electronBridge = options.electronBridge;
    const socketGateway = options.socketGateway;
    const authSessionState = options.authSessionState;
    validateAuthSessionState(authSessionState);
    const selectedAudioOutputState = options.selectedAudioOutputState;
    validateSelectedAudioOutputState(selectedAudioOutputState);
    const roomDirectoryState = options.roomDirectoryState;
    validateRoomDirectoryState(roomDirectoryState);
    const webSocketClass = options.webSocketClass;
    validateWebSocketClass(webSocketClass, 'App kernel');
    const runtimeManagers = createRuntimeManagerAccess({
        runtimeManagers: options.runtimeManagers,
        getActiveVoiceSession
    });
    const messageRenderer = options.messageRenderer;
    const voiceRoomCommands = options.voiceRoomCommands;
    const socketMessages = options.socketMessages;
    const reusedStores = options.reusedStores || {};
    const logOutputConfigState = options.logOutputConfigState;
    const sessionEngines = createSessionEngineAdapters(runtimeManagers);
    const mediaEngines = createRealtimeMediaEngineAdapters(runtimeManagers);
    let destroyed = false;
    const activeWaitCancellations = new Set();
    let welcomeResyncController = null;

    function createKernelDestroyedError(reason = 'destroyed') {
        const error = new Error(`[ClientV2] App kernel ${reason}`);
        error.code = 'CLIENT_V2_KERNEL_DESTROYED';
        return error;
    }

    function beginShutdown(reason = 'destroyed') {
        if (destroyed) return;
        destroyed = true;
        welcomeResyncSequence += 1;
        welcomeResyncController?.abort();
        welcomeResyncController = null;
        welcomeResyncDeferredForIdentity = false;
        welcomeResyncDeferredForConversations = false;
        const error = createKernelDestroyedError(reason);
        for (const cancel of Array.from(activeWaitCancellations)) {
            cancel(error);
        }
    }

    // ── 2. E2EE session gate & welcome-resync (inline; owns fail-closed sequencing) ──
    let latestE2eeServerProfileReady = null;

    const handleE2eeServerProfileReady = (event) => {
        if (destroyed) {
            return;
        }
        const detail = event?.detail;
        const serverProfileId = (detail?.serverProfileId || '');
        const userId = (detail?.userId || '');
        const clientProfileId = (detail?.clientProfileId || '');
        const connectionGeneration = Number(detail?.connectionGeneration);
        const serverProfilesStore = reusedStores.serverProfiles?.raw || null;
        const activeProfileId = (serverProfilesStore?.getActiveServer?.()?.id || '');
        if (
            !serverProfileId
            || !userId
            || !clientProfileId
            || activeProfileId !== clientProfileId
            || !socketGateway.isConnectionGenerationCurrent(connectionGeneration)
        ) {
            return;
        }
        latestE2eeServerProfileReady = Object.freeze({
            serverProfileId,
            userId,
            clientProfileId,
            connectionGeneration
        });
        resyncLoadedConversationsAfterWelcome();
    };

         let subscribedOutboxManager = null;
    let unsubscribeOutbox = null;
    let unsubscribeRoomAccessDenied = null;
    function attachConversationCryptoProjections() {
        const manager = runtimeManagers.getConversationCryptoManager();
        if (manager === subscribedOutboxManager) return;
        unsubscribeOutbox?.();
        unsubscribeRoomAccessDenied?.();
        subscribedOutboxManager = manager;
        unsubscribeOutbox = manager.subscribeOutbox(({ roomId, rows }) => {
            store.dispatch({ type: 'messages/outboxProjected', payload: { roomId, rows } });
        });
        unsubscribeRoomAccessDenied = manager.subscribeRoomAccessDenied(({ roomId }) => {
            store.dispatch({ type: 'conversations/accessDenied', payload: { roomId } });
        });
    }
    disposers.push(() => { unsubscribeOutbox?.(); unsubscribeRoomAccessDenied?.(); });
    const reportOutboxRecoveryFailure = (label, error) => {
        if (isExpectedPreconditionError(error)) console.debug(`[ClientV2] ${label} refused by an expected precondition`, error);
        else console.error(`[ClientV2] ${label} failed`, error);
    };
    let welcomeResyncSequence = 0;
    let welcomeResyncDeferredForIdentity = false;
    let welcomeResyncDeferredForConversations = false;
    function resyncLoadedConversationsAfterWelcome() {
        if (destroyed || !welcomeConnectionIsCurrent()) {
            return;
        }
        // Replay and unread-count refresh both authenticate with the trusted
        // deviceId, so a welcome that arrives before this device's identity is
        // ready (initializing, pending-link, recovering) must defer instead of
        // burning a 20s readiness timeout into a console error. The
        // identity-ready listener below re-invokes; a device that never becomes
        // ready (unlinked or replaced) has nothing it could resync.
        const identityDiagnostics = requireDeviceIdentityManager().getDiagnostics();
        if (!e2eeDiagnosticsMatchWelcomeScope(identityDiagnostics)) {
            welcomeResyncDeferredForIdentity = true;
            return;
        }
        attachConversationCryptoProjections();
        runtimeManagers.getConversationCryptoManager().resumeOutbox().catch(error => {
            if (!destroyed && welcomeConnectionIsCurrent()) reportOutboxRecoveryFailure('Outbox recovery', error);
        });
        welcomeResyncDeferredForIdentity = false;
        welcomeResyncController?.abort();
        const controller = browserRuntime.createAbortController();
        welcomeResyncController = controller;
        const signal = controller.signal;
        const sequence = ++welcomeResyncSequence;
        const conversationsById = store.getState()?.conversations?.byId || {};
        const knownRoomIds = Object.keys(conversationsById).filter((roomId) => !isLocalHistoryConversation(conversationsById[roomId]));
        const loadedRoomIds = knownRoomIds.filter(
            (roomId) => conversationsById[roomId]?.snapshotLoaded === true
        );
        if (knownRoomIds.length === 0) {
            // On a warm relaunch the identity-ready re-invocation can outrun
            // the first conversations sync. Without re-arming on the store,
            // the boot unread refresh silently never runs and unread
            // accumulated while the client was down stays invisible until a
            // live push arrives.
            welcomeResyncDeferredForConversations = true;
            return;
        }
        welcomeResyncDeferredForConversations = false;
        welcomeResyncDeferredForIdentity = true;
        const isCurrent = () => !destroyed
            && !signal.aborted
            && sequence === welcomeResyncSequence
            && welcomeResyncController === controller
            && welcomeConnectionIsCurrent()
            && e2eeDiagnosticsMatchWelcomeScope(requireDeviceIdentityManager().getDiagnostics());
        (async () => {
            if (!isCurrent()) return;
            const activeRoomId = store.getState()?.conversations?.activeRoomId;
            if (activeRoomId && knownRoomIds.includes(activeRoomId)) {
                await conversationNavigationOwner.synchronizeActiveConversation({ signal });
                if (!isCurrent()) return;
            }
            const pending = await runtimeManagers.getConversationCryptoManager().listOutbox();
            if (!isCurrent()) return;
            const replayRoomIds = [...new Set([...loadedRoomIds, ...pending
                .filter(record => record.disposition === 'pending' && record.failure?.kind === 'awaiting')
                .map(record => record.roomId)])];
            for (const roomId of replayRoomIds) {
                if (roomId === activeRoomId || isLocalHistoryConversation(store.getState()?.conversations?.byId?.[roomId])) continue;
                if (!isCurrent()) {
                    return;
                }
                try {
                    await conversationTransport.replayDeliveredEvents({
                        roomId,
                        reason: 'welcome-reconnect-resync',
                        signal
                    });
                    if (!isCurrent()) {
                        return;
                    }
                } catch (error) {
                    if (error?.code === 'CONVERSATION_ACCESS_DENIED') {
                        // The room became inaccessible (deleted or access
                        // revoked) while this client was disconnected; the room
                        // directory's own roomsChanged/roomDeleted snapshot
                        // reconciles local state, so skip it and keep resyncing
                        // the remaining rooms — this is an expected reconnect
                        // outcome, not a resync failure.
                        console.debug('[ClientV2] Welcome resync skipped an inaccessible room', {
                            roomId,
                            error: error?.message || String(error)
                        });
                        continue;
                    }
                    if (isUnverifiedUserRootChangeError(error)) {
                        console.debug('[ClientV2] Welcome resync skipped a room whose member identity root is unverified', {
                            roomId,
                            error: error?.message || String(error)
                        });
                        continue;
                    }
                    throw error;
                }
            }
            if (!isCurrent()) {
                return;
            }
            const readableRoomIds = knownRoomIds.filter((roomId) => !isLocalHistoryConversation(store.getState()?.conversations?.byId?.[roomId]));
            if (readableRoomIds.length === 0) {
                welcomeResyncDeferredForIdentity = false;
                return;
            }
            const counts = await conversationService.refreshConversationUnreadCounts({
                roomIds: readableRoomIds,
                signal
            });
            if (!isCurrent()) {
                return;
            }
            welcomeResyncDeferredForIdentity = false;
            console.debug('[ClientV2] welcome resync refreshed unread counts', {
                knownRoomCount: knownRoomIds.length,
                loadedRoomCount: loadedRoomIds.length,
                unreadRoomCount: Object.values(counts || {}).filter((count) => Number(count) > 0).length
            });
        })().catch((error) => {
            if (signal.aborted || destroyed || sequence !== welcomeResyncSequence) {
                return;
            }
            const detail = {
                loadedRoomCount: loadedRoomIds.length,
                knownRoomCount: knownRoomIds.length,
                error: error?.message || String(error),
                code: error?.code || null
            };
            if (isExpectedPreconditionError(error)) {
                welcomeResyncDeferredForIdentity = isReportedWorkerLossError(error);
                console.debug('[ClientV2] Welcome conversation resync refused by an expected precondition', detail, error);
                return;
            }
            welcomeResyncDeferredForIdentity = false;
            console.error('[ClientV2] Welcome conversation resync failed', detail, error);
        });
    }
    const wakeReadyRoomOutbox = (event) => {
        if (destroyed) return;
        runtimeManagers.getConversationCryptoManager().resumeOutbox({ roomId: event.detail.roomId, reason: 'room-ready' }).catch(error => {
            if (!destroyed) reportOutboxRecoveryFailure('Outbox room recovery', error);
        });
    };
    const wakeEndedInvitationOutbox = envelope => {
        if (destroyed || envelope.event !== 'pendingPrivateRoomInviteEnded') return;
        const invite = normalizePendingPrivateRoomInviteEndedDTO(envelope.data);
        runtimeManagers.getConversationCryptoManager().resumeOutbox({ roomId: invite.roomId, reason: 'invitation' }).catch(error => {
            if (!destroyed) reportOutboxRecoveryFailure('Invitation outbox recovery', error);
        });
    };
    let resyncedIdentityReadyRoomSessionReset = null;
    const recoverConversationsAfterIdentityReady = async () => {
        await Promise.resolve();
        const reset = runtimeManagers.getMLSGroupManager().identityReadyRoomSessionReset();
        const resetRetiredConversations = reset !== null && reset !== resyncedIdentityReadyRoomSessionReset;
        if (resetRetiredConversations) {
            resyncedIdentityReadyRoomSessionReset = reset;
        }
        if (reset !== null) await reset.settlement;
        if (destroyed) return;
        attachConversationCryptoProjections();
        runtimeManagers.getConversationCryptoManager().resumeOutbox().catch(error => {
            if (!destroyed) reportOutboxRecoveryFailure('Outbox identity recovery', error);
        });
        if (welcomeResyncDeferredForIdentity || resetRetiredConversations) {
            welcomeResyncDeferredForIdentity = false;
            resyncLoadedConversationsAfterWelcome();
        }
    };
    const refuseActiveConversationWhileUnlinked = () => {
        if (destroyed) return;
        refuseActiveConversationForPendingLink(store, requireDeviceIdentityManager().sendAdmissionRefusal(), 'client-v2-app-kernel');
    };
    const handleE2eeDeviceIdentityReadyForResync = () => {
        if (destroyed) return;
        recoverConversationsAfterIdentityReady().catch(error => {
            if (!destroyed) console[workerLossLogLevel(error)]('[ClientV2] Identity-ready conversation recovery failed', error);
        });
    };
    // Registered once the store exists (the store is constructed later in
    // this factory); resyncs deferred on an empty conversations map re-arm
    // when the first conversations sync lands.
    let unsubscribeWelcomeResyncConversationsReady = null;
    const subscribeWelcomeResyncConversationsReady = (appStore) => {
        unsubscribeWelcomeResyncConversationsReady = appStore.subscribeSelector(
            (state) => {
                const roomId = state?.conversations?.activeRoomId;
                const localRoomId = state?.conversations?.byId?.[roomId]?.snapshotLoadStage === 'local-history' ? roomId : '';
                return `${Object.keys(state?.conversations?.byId || {}).length > 0}:${localRoomId}`;
            },
            (eligibility, previousEligibility) => {
                const hasConversations = eligibility.startsWith('true:');
                const localRoomId = eligibility.slice(eligibility.indexOf(':') + 1);
                if ((hasConversations && welcomeResyncDeferredForConversations)
                    || (localRoomId && eligibility !== previousEligibility && welcomeConnectionIsCurrent())) {
                    welcomeResyncDeferredForConversations = false;
                    resyncLoadedConversationsAfterWelcome();
                }
            }
        );
    };

    const removeE2eeServerProfileReadyListener = () => {
        browserRuntime.removeEventListener(E2EE_SERVER_PROFILE_READY_EVENT, handleE2eeServerProfileReady);
        browserRuntime.removeEventListener('client-v2-text-room-mls-ready', wakeReadyRoomOutbox);
        browserRuntime.removeEventListener(E2EE_DEVICE_IDENTITY_READY_EVENT, handleE2eeDeviceIdentityReadyForResync);
        browserRuntime.removeEventListener(E2EE_DEVICE_LINKING_STATE_CHANGED_EVENT, refuseActiveConversationWhileUnlinked);
        if (unsubscribeWelcomeResyncConversationsReady) {
            unsubscribeWelcomeResyncConversationsReady();
            unsubscribeWelcomeResyncConversationsReady = null;
        }
    };

    // Sign-out teardown: the auth session presentation owner dispatches
    // this after clearing the canonical auth session; every manager holding
    // per-user E2EE state in memory clears itself.
    const handleE2eeSessionSignedOut = () => {
        store.dispatch({
            type: 'remote/reset',
            payload: { reason: E2EE_SESSION_SIGNED_OUT_EVENT }
        });
        latestE2eeServerProfileReady = null;
        welcomeResyncSequence += 1;
        welcomeResyncController?.abort();
        welcomeResyncController = null;
        welcomeResyncDeferredForIdentity = false;
        welcomeResyncDeferredForConversations = false;
        const conversationCryptoManagerInstance = runtimeManagers.getConversationCryptoManager();
        if (!conversationCryptoManagerInstance || typeof conversationCryptoManagerInstance.clearSessionState !== 'function') {
            throw new Error('[ClientV2] ConversationCryptoManager is required for sign-out E2EE teardown');
        }
        conversationCryptoManagerInstance.clearSessionState();
        const mediaEncryptionManagerInstance = runtimeManagers.getMediaEncryptionManager();
        if (!mediaEncryptionManagerInstance || typeof mediaEncryptionManagerInstance.clearSessionState !== 'function') {
            throw new Error('[ClientV2] MediaEncryptionManager is required for sign-out E2EE teardown');
        }
        mediaEncryptionManagerInstance.clearSessionState();
        // recovery metadata, scheduled backup flushes, and the panel's
        // plaintext root recovery phrase must not survive into the next account.
        const recoveryBackupManagerInstance = runtimeManagers.getRecoveryBackupManager();
        if (!recoveryBackupManagerInstance || typeof recoveryBackupManagerInstance.clearSessionState !== 'function') {
            throw new Error('[ClientV2] RecoveryBackupManager is required for sign-out E2EE teardown');
        }
        recoveryBackupManagerInstance.clearSessionState();
        const recoverySecurityPanelInstance = runtimeManagers.getRecoverySecurityPanel();
        if (!recoverySecurityPanelInstance || typeof recoverySecurityPanelInstance.clearSessionState !== 'function') {
            throw new Error('[ClientV2] RecoverySecurityPanel is required for sign-out E2EE teardown');
        }
        recoverySecurityPanelInstance.clearSessionState();
        if (typeof runtimeManagers.cancelTextRoomMlsEnrollment !== 'function') {
            throw new Error('[ClientV2] ClientV2RuntimeManagers.cancelTextRoomMlsEnrollment is required for sign-out E2EE teardown');
        }
        runtimeManagers.cancelTextRoomMlsEnrollment('e2ee-session-signed-out');
        conversationSendReplyOwner.discardAccountComposerDraft();
    };
    const removeE2eeSessionSignedOutListener = () => {
        browserRuntime.removeEventListener(E2EE_SESSION_SIGNED_OUT_EVENT, handleE2eeSessionSignedOut);
    };

    function requireDeviceIdentityManager() {
        const manager = runtimeManagers.getDeviceIdentityManager();
        if (!manager || typeof manager.getDiagnostics !== 'function') {
            throw new Error('[ClientV2] DeviceIdentityManager is not initialized');
        }
        return manager;
    }

    function createDeviceIdentityReadinessError(diagnostics, reason) {
        const status = String(diagnostics?.status ?? 'unknown');
        const lastErrorMessage = diagnostics?.lastError?.message;
        const suffix = typeof lastErrorMessage === 'string' && lastErrorMessage.trim()
            ? `: ${lastErrorMessage.trim()}`
            : '';
        const error = new Error(`[ClientV2] E2EE device identity ${reason}; status=${status}${suffix}`);
        error.code = status === 'held-elsewhere' ? 'E2EE_SCOPE_HELD_ELSEWHERE' : 'E2EE_DEVICE_IDENTITY_NOT_READY';
        return error;
    }

    function welcomeConnectionIsCurrent() {
        if (!latestE2eeServerProfileReady) return false;
        const state = socketGateway.getState();
        return state.attached === true && state.connectionState === 'connected'
            && socketGateway.isConnectionGenerationCurrent(latestE2eeServerProfileReady.connectionGeneration)
            && reusedStores.serverProfiles?.raw?.getActiveServer?.()?.id === latestE2eeServerProfileReady.clientProfileId;
    }

    function e2eeDiagnosticsMatchCurrentWelcome(diagnostics) {
        if (!latestE2eeServerProfileReady) {
            return false;
        }
        const activeProfileId = (reusedStores.serverProfiles?.raw?.getActiveServer?.()?.id || '');
        return activeProfileId === latestE2eeServerProfileReady.clientProfileId
            && socketGateway.isConnectionGenerationCurrent(latestE2eeServerProfileReady.connectionGeneration)
            && diagnostics?.serverProfileId === latestE2eeServerProfileReady.serverProfileId
            && diagnostics.userId === latestE2eeServerProfileReady.userId;
    }

    function e2eeDiagnosticsMatchWelcomeScope(diagnostics) {
        return diagnostics?.status === 'ready' &&
            e2eeDiagnosticsMatchCurrentWelcome(diagnostics);
    }

    function e2eeDeviceIdentityIsPendingLink(diagnostics) {
        return diagnostics?.status === 'pending-link' &&
            e2eeDiagnosticsMatchCurrentWelcome(diagnostics);
    }

    function e2eeDeviceIdentityRequiresRecovery(diagnostics) {
        return diagnostics?.status === 'recovery-required' &&
            e2eeDiagnosticsMatchCurrentWelcome(diagnostics);
    }

    function e2eeDeviceIdentityIsHeldElsewhere(diagnostics) {
        return diagnostics?.status === 'held-elsewhere' && e2eeDiagnosticsMatchCurrentWelcome(diagnostics);
    }

    async function waitForE2eeDeviceIdentityReady(waitOptions = {}) {
        if (destroyed) {
            throw createKernelDestroyedError();
        }
        const signal = waitOptions.signal;
        if (signal?.aborted) return null;
        const manager = requireDeviceIdentityManager();
        const allowPendingLink = waitOptions.allowPendingLink === true;
        const allowRecoveryRequired = waitOptions.allowRecoveryRequired === true;
        const initialDiagnostics = manager.getDiagnostics();
        if (e2eeDiagnosticsMatchWelcomeScope(initialDiagnostics)) {
            return initialDiagnostics;
        }
        if (allowPendingLink && e2eeDeviceIdentityIsPendingLink(initialDiagnostics)) {
            return null;
        }
        if (allowRecoveryRequired && e2eeDeviceIdentityRequiresRecovery(initialDiagnostics)) {
            return null;
        }
        if (e2eeDeviceIdentityIsHeldElsewhere(initialDiagnostics)) {
            throw createDeviceIdentityReadinessError(initialDiagnostics, 'is open in another tab or window');
        }
        if (e2eeDeviceIdentityRequiresRecovery(initialDiagnostics)) {
            throw createDeviceIdentityReadinessError(initialDiagnostics, 'requires recovery or explicit replacement');
        }
        if (
            initialDiagnostics?.status === 'failed' &&
            latestE2eeServerProfileReady &&
            initialDiagnostics.serverProfileId === latestE2eeServerProfileReady.serverProfileId &&
            initialDiagnostics.userId === latestE2eeServerProfileReady.userId
        ) {
            throw createDeviceIdentityReadinessError(initialDiagnostics, 'failed');
        }

        const requestedTimeoutMs = Number(waitOptions.timeoutMs);
        const timeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
            ? requestedTimeoutMs
            : 20000;

        return await new Promise((resolve, reject) => {
            let timeoutId = null;
            let settled = false;
            let cancel = null;

            const cleanup = () => {
                browserRuntime.removeEventListener(E2EE_SERVER_PROFILE_READY_EVENT, handleServerProfileReady);
                browserRuntime.removeEventListener(E2EE_DEVICE_IDENTITY_READY_EVENT, handleReady);
                browserRuntime.removeEventListener(E2EE_DEVICE_IDENTITY_FAILED_EVENT, handleFailed);
                browserRuntime.removeEventListener(E2EE_DEVICE_LINKING_STATE_CHANGED_EVENT, handleLinkingStateChanged);
                if (timeoutId !== null) {
                    clearScheduledTimeout(timeoutId);
                    timeoutId = null;
                }
                signal?.removeEventListener('abort', handleAbort);
                if (cancel) {
                    activeWaitCancellations.delete(cancel);
                    cancel = null;
                }
            };
            const settle = (callback) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                callback();
            };
            cancel = (error) => settle(() => reject(error));
            activeWaitCancellations.add(cancel);
            const checkCurrentStatus = () => {
                const diagnostics = manager.getDiagnostics();
                if (e2eeDiagnosticsMatchWelcomeScope(diagnostics)) {
                    settle(() => resolve(diagnostics));
                    return true;
                }
                if (allowPendingLink && e2eeDeviceIdentityIsPendingLink(diagnostics)) {
                    settle(() => resolve(null));
                    return true;
                }
                if (allowRecoveryRequired && e2eeDeviceIdentityRequiresRecovery(diagnostics)) {
                    settle(() => resolve(null));
                    return true;
                }
                if (e2eeDeviceIdentityIsHeldElsewhere(diagnostics)) {
                    settle(() => reject(createDeviceIdentityReadinessError(diagnostics, 'is open in another tab or window')));
                    return true;
                }
                if (e2eeDeviceIdentityRequiresRecovery(diagnostics)) {
                    settle(() => reject(createDeviceIdentityReadinessError(diagnostics, 'requires recovery or explicit replacement')));
                    return true;
                }
                if (
                    diagnostics?.status === 'failed' &&
                    latestE2eeServerProfileReady &&
                    diagnostics.serverProfileId === latestE2eeServerProfileReady.serverProfileId &&
                    diagnostics.userId === latestE2eeServerProfileReady.userId
                ) {
                    settle(() => reject(createDeviceIdentityReadinessError(diagnostics, 'failed')));
                    return true;
                }
                return false;
            };
            const handleAbort = () => settle(() => resolve(null));
            const handleServerProfileReady = () => {
                checkCurrentStatus();
            };
            const handleReady = () => {
                checkCurrentStatus();
            };
            const handleLinkingStateChanged = () => {
                checkCurrentStatus();
            };
            const handleFailed = () => {
                const diagnostics = manager.getDiagnostics();
                settle(() => reject(createDeviceIdentityReadinessError(diagnostics, 'failed')));
            };

            browserRuntime.addEventListener(E2EE_SERVER_PROFILE_READY_EVENT, handleServerProfileReady);
            browserRuntime.addEventListener(E2EE_DEVICE_IDENTITY_READY_EVENT, handleReady);
            browserRuntime.addEventListener(E2EE_DEVICE_IDENTITY_FAILED_EVENT, handleFailed);
            browserRuntime.addEventListener(E2EE_DEVICE_LINKING_STATE_CHANGED_EVENT, handleLinkingStateChanged);
            signal?.addEventListener('abort', handleAbort, { once: true });
            if (signal?.aborted) {
                handleAbort();
                return;
            }
            if (checkCurrentStatus()) {
                return;
            }

            timeoutId = scheduleTimeout(() => {
                const diagnostics = manager.getDiagnostics();
                settle(() => reject(createDeviceIdentityReadinessError(diagnostics, `was not ready after ${timeoutMs}ms`)));
            }, timeoutMs);
            waitOptions.onPending?.();
        });
    }

    async function requireE2eeSendReadiness(roomId) {
        const normalizedRoomId = (roomId ?? '');
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] E2EE send readiness requires roomId');
        }
        const manager = requireDeviceIdentityManager();
        const diagnostics = manager.getDiagnostics();
        if (
            !e2eeDiagnosticsMatchCurrentWelcome(diagnostics) ||
            !['ready', 'pending-link', 'recovery-required', 'held-elsewhere', 'failed'].includes(String(diagnostics?.status || ''))
        ) {
            // A device that lands in pending-link or recovery-required while
            // this wait is in flight (e.g. it was just recovered away on
            // another device) must settle immediately so requireSendReadiness
            // below produces the canonical coded send failure instead of a
            // 20s readiness timeout.
            await waitForE2eeDeviceIdentityReady({
                timeoutMs: 20000,
                allowPendingLink: true,
                allowRecoveryRequired: true
            });
        }
        if (typeof manager.requireSendReadiness !== 'function') {
            throw new Error('[ClientV2] DeviceIdentityManager requireSendReadiness is unavailable');
        }
        return await manager.requireSendReadiness({
            roomId: normalizedRoomId
        });
    }

    const conversationCryptoManager = createConversationCryptoManagerAdapter({
        runtimeManagers,
        waitForE2eeDeviceIdentityReady,
        requireE2eeSendReadiness,
        getTextRoomMlsEnrollmentDiagnostics: () => runtimeManagers.getTextRoomMlsEnrollmentDiagnostics()
    });
    async function assertConversationOpenReady({ roomId, roomType, encryptionMode } = {}) {
        const normalizedRoomId = (roomId ?? '');
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] openConversation readiness requires roomId');
        }
        const canonicalRoomType = normalizeRuntimeString(roomType).toLowerCase();
        if (!['voice', 'text', 'forum'].includes(canonicalRoomType)) {
            throw new Error(`[ClientV2] openConversation ${normalizedRoomId} requires canonical roomType`);
        }
        const canonicalEncryptionMode = normalizeRuntimeString(encryptionMode);
        const expectedEncryptionMode = resolveRuntimeRoomEncryptionMode(canonicalRoomType);
        if (canonicalEncryptionMode !== expectedEncryptionMode) {
            throw new Error(`[ClientV2] openConversation ${normalizedRoomId} has invalid encryptionMode "${canonicalEncryptionMode}" for roomType "${canonicalRoomType}"`);
        }
        const state = store.getState();
        const conversation = state.conversations?.byId?.[normalizedRoomId] || null;
        const directoryRoom = typeof roomDirectoryState.findRoomById === 'function'
            ? roomDirectoryState.findRoomById(normalizedRoomId)
            : null;
        const directoryRoomType = typeof roomDirectoryState.getRoomType === 'function'
            ? roomDirectoryState.getRoomType(normalizedRoomId)
            : null;
        const observedRoomTypes = [
            normalizeRuntimeString(conversation?.roomType).toLowerCase(),
            normalizeRuntimeString(directoryRoom?.roomType).toLowerCase(),
            normalizeRuntimeString(directoryRoomType).toLowerCase()
        ].filter(Boolean);
        const conflictingRoomType = observedRoomTypes.find((observedRoomType) => observedRoomType !== canonicalRoomType) || null;
        if (conflictingRoomType) {
            throw new Error(`[ClientV2] openConversation ${normalizedRoomId} roomType conflict server="${canonicalRoomType}" local="${conflictingRoomType}"`);
        }
        const observedEncryptionModes = [
            normalizeRuntimeString(conversation?.encryptionMode),
            normalizeRuntimeString(directoryRoom?.encryptionMode)
        ].filter(Boolean);
        const conflictingEncryptionMode = observedEncryptionModes.find((observedEncryptionMode) => observedEncryptionMode !== canonicalEncryptionMode) || null;
        if (conflictingEncryptionMode) {
            throw new Error(`[ClientV2] openConversation ${normalizedRoomId} encryptionMode conflict server="${canonicalEncryptionMode}" local="${conflictingEncryptionMode}"`);
        }
        if (canonicalRoomType !== 'text') {
            return { encryptedMls: false };
        }
        const readiness = await conversationCryptoManager.assertOpenConversationMlsReady(normalizedRoomId);
        if (readiness.outcome === 'refused') return readiness;
        return { encryptedMls: true };
    }
    // ── 3. Store, runtime sync & dispatch ───────────────────────────
    const getAuthSessionPresentationOwner = sessionEngines.getAuthSessionPresentationOwner;
    function requireAuthSessionPresentationOwner() {
        const owner = getAuthSessionPresentationOwner();
        if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
            throw new Error('[ClientV2] AuthSessionPresentationOwner is required');
        }
        return owner;
    }
    const sessionSocketOwner = createSessionSocketOwner({
        reusedStores,
        connectionOperations: options.runtimeManagers.getSessionSocketConnectionOperations(),
        serverSidebarOperations: options.runtimeManagers.getSessionSocketServerSidebarOperations(),
        syncServerProfiles
    });
    const runtimeSocketTransport = createRuntimeSocketTransport({
        sessionSocketOwner,
        socketMessages,
        webSocketClass
    });
    const captureRuntimeState = createCaptureRuntimeState();
    const screenSharePolicyState = createScreenSharePolicyState();
    const capabilityGateState = createCapabilityGateState();
    const screenWatchPreferencesState = createScreenWatchPreferencesState();
    validateLogOutputConfigState(logOutputConfigState);

    const store = new AppStore({
        initialState: createInitialAppState()
    });
    subscribeWelcomeResyncConversationsReady(store);
    disposers.push(removeE2eeServerProfileReadyListener);
    disposers.push(removeE2eeSessionSignedOutListener);
    let runtimeSyncCoordinator = null;

    function waitForState(predicate, options = {}) {
        if (destroyed) {
            return Promise.reject(createKernelDestroyedError());
        }
        if (typeof predicate !== 'function') {
            throw new Error('[ClientV2] waitForState requires a predicate function');
        }

        const timeoutMs = Number(options.timeoutMs || 10000);
        const description = String(options.description || 'Client V2 state condition');
        const currentState = store.getState();
        const immediateResult = predicate(currentState);
        if (immediateResult) {
            return Promise.resolve(immediateResult === true ? currentState : immediateResult);
        }

        return new Promise((resolve, reject) => {
            let unsubscribe = null;
            let timeoutId = null;
            let settled = false;
            let cancel = null;

            const cleanup = () => {
                if (unsubscribe) {
                    unsubscribe();
                    unsubscribe = null;
                }
                if (timeoutId) {
                    clearScheduledTimeout(timeoutId);
                    timeoutId = null;
                }
                if (cancel) {
                    activeWaitCancellations.delete(cancel);
                    cancel = null;
                }
            };
            const settle = (callback) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                callback();
            };
            cancel = (error) => settle(() => reject(error));
            activeWaitCancellations.add(cancel);

            unsubscribe = store.subscribe((nextState) => {
                try {
                    const result = predicate(nextState);
                    if (!result) {
                        return;
                    }

                    settle(() => resolve(result === true ? nextState : result));
                } catch (error) {
                    settle(() => reject(error));
                }
            });

            timeoutId = scheduleTimeout(() => {
                settle(() => reject(new Error(`Timed out waiting for ${description} after ${timeoutMs}ms`)));
            }, timeoutMs);
        });
    }

    function waitForRuntimeReady(options = {}) {
        return waitForState((state) => state.session?.runtimeReady === true, {
            timeoutMs: options.timeoutMs,
            description: options.description || 'runtime readiness'
        });
    }

    function waitForRuntimeState(predicate, options = {}) {
        if (typeof predicate !== 'function') {
            throw new Error('[ClientV2] waitForRuntimeState requires a predicate function');
        }

        return waitForState(predicate, {
            timeoutMs: options.timeoutMs,
            description: options.description || 'runtime state condition'
        });
    }

    function syncServerProfiles() {
        const snapshot = reusedStores.serverProfiles?.getSnapshot?.();
        if (!snapshot) {
            return;
        }

        store.dispatch({
            type: 'serverProfiles/synced',
            payload: snapshot
        });
        store.dispatch({
            type: 'preferences/synced',
            payload: {
                activeServerProfileId: snapshot.activeProfileId || null
            }
        });
    }

    function syncNotifications() {
        const snapshot = reusedStores.notifications?.getSnapshot?.();
        if (!snapshot) {
            return;
        }

        store.dispatch({
            type: 'notifications/synced',
            payload: snapshot
        });
    }

    function syncUserVolumes() {
        const snapshot = reusedStores.userVolumes?.getSnapshot?.();
        if (!snapshot) {
            return;
        }

        store.dispatch({
            type: 'userVolumes/synced',
            payload: snapshot
        });
    }

    function syncAllReusedStores() {
        syncServerProfiles();
        syncNotifications();
        syncUserVolumes();
    }

    function applyRuntimeState(runtimeState) {
        if (!runtimeState || typeof runtimeState !== 'object') {
            throw new Error('[ClientV2] applyRuntimeState requires runtime state');
        }

        socketGateway.attachTransport(
            runtimeState.session?.connectionStatus === 'connected'
                ? runtimeSocketTransport
                : null
        );
        socketGateway.setConnectionState(runtimeState.session?.connectionStatus || 'idle');

        store.dispatch({
            type: 'session/updated',
            payload: {
                authStatus: runtimeState.session?.authStatus || 'unknown',
                currentUser: runtimeState.session?.currentUser || null,
                serverUrl: runtimeState.session?.serverUrl || null,
                runtimeReady: runtimeState.ready === true,
                clientId: runtimeState.session?.clientId || null,
                lastWelcomeAt: runtimeState.session?.lastWelcomeAt || null,
                source: 'runtime-sync:session-engine-telemetry',
                engineTelemetry: true
            }
        });
        store.dispatch({
            type: 'directory/synced',
            payload: runtimeState.directory || {}
        });
        store.dispatch({
            type: 'users/synced',
            payload: runtimeState.users || {}
        });
        store.dispatch({
            type: 'conversations/synced',
            payload: {
                ...(runtimeState.conversations || {}),
                directoryComplete: runtimeState.session?.connectionStatus === 'connected' &&
                    runtimeState.session?.authStatus === 'authenticated' &&
                    runtimeManagers.getRoomDirectoryManager()?.getAdmittedDirectoryRevision(socketGateway.getState().connectionGeneration) > 0
            }
        });
        store.dispatch({
            type: 'voice/synced',
            payload: {
                ...(runtimeState.voice || {}),
                owner: 'client-v2-realtime-media-service',
                source: 'runtime-sync:voice-owner-snapshot'
            }
        });
        store.dispatch({
            type: 'screenShares/synced',
            payload: {
                ...(runtimeState.screenShares || {}),
                source: 'runtime-sync:screen-share-engine-telemetry',
                engineTelemetry: true
            }
        });
    }

    function forceFreshRuntimeSync() {
        syncServerProfiles();
        applyRuntimeState(runtimeSyncCoordinator.syncNow());
        return store.getState();
    }

    function syncRuntimeState() {
        const runtimeState = runtimeSyncCoordinator.syncNow();
        applyRuntimeState(runtimeState);
        return runtimeState;
    }

    runtimeSyncCoordinator = createRuntimeSyncCoordinator({
        roomDirectoryState,
        authSessionState,
        runtimeManagers,
        getClientId: sessionSocketOwner.getClientId,
        webSocketClass,
        reportRuntimeInvariantViolation: (fault) => console.error('[ClientV2] Runtime voice projection invariant violated', fault)
    });
    disposers.push(() => runtimeSyncCoordinator.destroy?.());

    function claimSessionState(source, patch = {}) {
        store.dispatch({
            type: 'session/updated',
            payload: {
                ...patch,
                owner: 'client-v2-session-service',
                source
            }
        });
        return store.getState().session;
    }

    function claimVoiceState(source, patch = {}) {
        store.dispatch({
            type: 'voice/synced',
            payload: {
                ...patch,
                owner: 'client-v2-realtime-media-service',
                source
            }
        });
        return store.getState().voice;
    }


    function claimScreenShareState(source, patch = {}) {
        store.dispatch({
            type: 'screenShares/synced',
            payload: {
                ...patch,
                owner: 'client-v2-realtime-media-service',
                source
            }
        });
        return store.getState().screenShares;
    }

    if (reusedStores.serverProfiles?.subscribe) {
        disposers.push(reusedStores.serverProfiles.subscribe(() => {
            syncServerProfiles();
        }));
    }

    if (reusedStores.notifications?.subscribe) {
        disposers.push(reusedStores.notifications.subscribe(() => {
            syncNotifications();
        }));
    }

    if (reusedStores.userVolumes?.subscribe) {
        disposers.push(reusedStores.userVolumes.subscribe(() => {
            syncUserVolumes();
        }));
    }

    disposers.push(runtimeSyncCoordinator.subscribe((runtimeState) => {
        applyRuntimeState(runtimeState);
    }));

    if (typeof socketGateway.subscribe === 'function') {
        disposers.push(socketGateway.subscribe((gatewayState) => {
            store.dispatch({
                type: 'session/updated',
                payload: {
                    connectionStatus: gatewayState.connectionState || 'idle',
                    lastError: gatewayState.lastError || null,
                    owner: 'client-v2-session-service',
                    source: 'client-v2-socket-gateway'
                }
            });
        }));
    }
    if (typeof socketGateway.subscribeInboundEvents === 'function') {
        disposers.push(socketGateway.subscribeInboundEvents((envelope) => {
            if (envelope?.event !== 'error') {
                return;
            }
            const code = envelope?.data?.error?.code;
            if (code !== 'TELEMETRY_SESSION_EXPIRED' && code !== 'TELEMETRY_SESSION_NOT_ACTIVE') {
                return;
            }
            runtimeManagers.getCaptureProviderLifecycleOwner()?.getTelemetryCollector()?.expireSession();
            socketGateway.recordInboundEventAccepted?.({
                ...envelope,
                canonicalName: 'TelemetrySessionLifecycleError'
            });
        }, {
            owner: 'client-v2-socket-error-event-owner'
        }));
    }

    // ── 4. Services & event owners ─────────────────────────────────
    const forumAuthorities = new WeakMap();
    const isForumAuthorityCurrent = owner => {
        try { socketGateway.assertConnectionLease(owner.admission.value, 'forum publication'); }
        catch (error) {
            if (!socketGateway.isOwnedConnectionCancellation(error, owner.admission.value)) throw error;
            return false;
        }
        return owner.profileId === store.getState().serverProfiles.activeProfileId
            && owner.userId === authSessionState.getCurrentUserId()
            && owner.roomDirectoryManager === sessionEngines.getRoomDirectoryManager();
    };
    const getRoomClassificationPins = async (authority = {}) => {
        let owner = forumAuthorities.get(authority);
        if (!owner) {
            const admission = socketGateway.tryCaptureConnectionLease(socketGateway.getState().connectionGeneration);
            owner = { admission, profileId: store.getState().serverProfiles.activeProfileId,
                userId: authSessionState.getCurrentUserId(), roomDirectoryManager: sessionEngines.getRoomDirectoryManager(),
                clientId: sessionSocketOwner.getClientId(), connectionGeneration: socketGateway.getState().connectionGeneration };
            forumAuthorities.set(authority, owner);
            if (admission.outcome === 'available') authority.connectionLease = admission.value;
        }
        if (owner.admission.outcome !== 'available' || !owner.userId) {
            return roomId => Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE', roomId });
        }
        const roomDirectoryManager = owner.roomDirectoryManager;
        if (!roomDirectoryManager || typeof roomDirectoryManager.classificationPinReader !== 'function') {
            throw new Error('[ClientV2] RoomDirectoryManager.classificationPinReader is required for forum classification');
        }
        let pinOf;
        try {
            pinOf = await owner.admission.value.wait('forum classification read', () => roomDirectoryManager.classificationPinReader(authority));
            if (authority.retryRoomPrivacy === true && !owner.privacyRetried
                && (pinOf.status.state !== 'complete' || pinOf.status.cause)) {
                if (!isForumAuthorityCurrent(owner)) {
                    return roomId => Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_CONNECTION_STALE', roomId });
                }
                owner.privacyRetried = true;
                await owner.admission.value.wait('forum local privacy retry', () => requireDeviceIdentityManager().retryLocalRoomEncryptionEvidence());
                pinOf = await owner.admission.value.wait('forum classification after retry', () => roomDirectoryManager.classificationPinReader(authority));
            }
        } catch (error) {
            if (!socketGateway.isOwnedConnectionCancellation(error, owner.admission.value)) throw error;
            return roomId => Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_CONNECTION_STALE', roomId });
        }
        if (!isForumAuthorityCurrent(owner) || pinOf(null)?.code === 'CLIENT_V2_SOCKET_CONNECTION_STALE') {
            return roomId => Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_CONNECTION_STALE', roomId });
        }
        store.dispatch({ type: 'forum/privacyObserved', payload: { status: pinOf.status } });
        return roomId => {
            if (!isForumAuthorityCurrent(owner)) {
                return Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_CONNECTION_STALE', roomId });
            }
            const decision = pinOf(roomId);
            if (decision?.code === 'CLIENT_V2_SOCKET_CONNECTION_STALE') return decision;
            const refusal = decision?.outcome === 'refused' ? decision : decision === null ? null
                : Object.freeze({ outcome: 'refused', code: ROOM_CLASSIFICATION_REFUSED_CODE, roomId });
            store.dispatch({ type: 'forum/admissionDecided', payload: { roomId, refusal } });
            return decision;
        };
    };
    const conversationEventOwner = createConversationEventOwner({
        store,
        socketGateway,
        getRoomClassificationPins
    });
    disposers.push(() => conversationEventOwner.stop());
    const realtimeMediaEventOwner = createRealtimeMediaEventOwner({
        store,
        socketGateway,
        mediaEngines
    });
    disposers.push(() => realtimeMediaEventOwner.stop());
    const activeVoiceSessionEventOwner = createActiveVoiceSessionEventOwner({
        socketGateway,
        mediaEngines
    });
    disposers.push(() => activeVoiceSessionEventOwner.stop());
    const conversationTransport = createConversationTransport({
        socketGateway,
        browserRuntime,
        scheduleTimeout,
        clearScheduledTimeout,
        conversationCryptoManager
    });
    disposers.push(() => conversationTransport.stop());
    let commands = null;
    const pendingRoomOpenAnchorState = createPendingRoomOpenAnchorState();
    let conversationNavigationOwner = null;
    const conversationRenderer = createConversationRenderer({
        onViewportChanged: () => conversationNavigationOwner?.onViewportChanged(),
        store,
        runtimeObject,
        browserRuntime,
        messageRenderer,
        scheduleTimeout,
        clearScheduledTimeout,
        logger: runtimeObject.appLogger || null,
        pendingOpenAnchorState: pendingRoomOpenAnchorState,
        writeClipboardText: (text) => electronBridge.clipboardWriteText(text),
        historyRecovery: {
            snapshot(roomId) {
                const identity = requireDeviceIdentityManager();
                const linking = identity.getDeviceLinkingState();
                const transfer = runtimeManagers.getHistoryTransferManager().getSnapshot();
                const room = transfer.requester.rooms.find(entry => entry.roomId === roomId);
                return {
                    ready: identity.getDiagnostics().status === 'ready',
                    otherDeviceCount: linking.trustedDevices.filter(device => device.deviceId !== linking.deviceId && device.trustState === 'trusted').length,
                    state: room?.state ?? 'idle',
                    requesting: transfer.requester.phase === 'requesting'
                };
            },
            request: roomId => runtimeManagers.getHistoryTransferManager().requestHistoryForRoom(roomId),
            subscribe(listener) {
                const events = ['e2ee-history-transfer-state-changed', 'e2ee-device-linking-state-changed'];
                for (const name of events) browserRuntime.addEventListener(name, listener);
                return () => { for (const name of events) browserRuntime.removeEventListener(name, listener); };
            }
        },
        getEnsureTextRoomMlsReadyCommand() {
            const command = commands?.ensureTextRoomMlsReady;
            if (typeof command !== 'function') throw new Error('[ClientV2] ensureTextRoomMlsReady command is not attached');
            return command;
        },
        getVotePollCommand() {
            const votePollCommand = commands?.votePoll;
            if (typeof votePollCommand !== 'function') {
                throw new Error('[ClientV2] votePoll command is not attached');
            }
            return votePollCommand;
        },
        getOpenConversationCommand() {
            const command = commands?.openConversation;
            if (typeof command !== 'function') throw new Error('[ClientV2] openConversation command is not attached');
            return command;
        },
        getRetryPendingMessageCommand() {
            const retryCommand = commands?.retryPendingMessage;
            if (typeof retryCommand !== 'function') {
                throw new Error('[ClientV2] retryPendingMessage command is not attached');
            }
            return retryCommand;
        },
        getDiscardPendingMessageCommand() {
            const discardCommand = commands?.discardPendingMessage;
            if (typeof discardCommand !== 'function') {
                throw new Error('[ClientV2] discardPendingMessage command is not attached');
            }
            return discardCommand;
        },
        editMessage: payload => commands.editMessage(payload),
        getDeleteMessageCommand() {
            const deleteCommand = commands?.deleteMessage;
            if (typeof deleteCommand !== 'function') {
                throw new Error('[ClientV2] deleteMessage command is not attached');
            }
            return deleteCommand;
        },
        getDeleteMessageForMeCommand() {
            const deleteForMeCommand = commands?.deleteMessageForMe;
            if (typeof deleteForMeCommand !== 'function') {
                throw new Error('[ClientV2] deleteMessageForMe command is not attached');
            }
            return deleteForMeCommand;
        },
        getChatPermissionsCommand() {
            const chatPermissionsCommand = commands?.getChatPermissions;
            if (typeof chatPermissionsCommand !== 'function') {
                throw new Error('[ClientV2] getChatPermissions command is not attached');
            }
            return chatPermissionsCommand;
        },
        getAcceptUnverifiedUserRootCommand() {
            const acceptCommand = commands?.acceptUnverifiedUserRoot;
            if (typeof acceptCommand !== 'function') {
                throw new Error('[ClientV2] acceptUnverifiedUserRoot command is not attached');
            }
            return acceptCommand;
        }
    });
    disposers.push(() => conversationRenderer.stop());

    const conversationCallPanel = createConversationCallPanel({
        store,
        browserRuntime,
        mediaEngines,
        scheduleTimeout,
        clearScheduledTimeout,
        logger: runtimeObject.appLogger || null,
        getStartConversationCallCommand() {
            const startCommand = commands?.startConversationCall;
            if (typeof startCommand !== 'function') {
                throw new Error('[ClientV2] startConversationCall command is not attached');
            }
            return startCommand;
        },
        getJoinConversationCallCommand() {
            const joinCommand = commands?.joinConversationCall;
            if (typeof joinCommand !== 'function') {
                throw new Error('[ClientV2] joinConversationCall command is not attached');
            }
            return joinCommand;
        },
        getLeaveConversationCallCommand() {
            const leaveCommand = commands?.leaveConversationCall;
            if (typeof leaveCommand !== 'function') {
                throw new Error('[ClientV2] leaveConversationCall command is not attached');
            }
            return leaveCommand;
        },
        getWatchScreenShareCommand() {
            const watchCommand = commands?.watchScreenShare;
            if (typeof watchCommand !== 'function') {
                throw new Error('[ClientV2] watchScreenShare command is not attached');
            }
            return watchCommand;
        }
    });
    disposers.push(() => conversationCallPanel.stop());

    let profileTransitionTail = Promise.resolve();
    const selectServerProfileCommand = ({ profileId, forceRefresh = false } = {}) => {
        const transition = profileTransitionTail.then(async () => {
            const normalizedProfileId = (profileId || '');
            if (!normalizedProfileId) {
                throw new Error('[ClientV2] selectServerProfile requires profileId');
            }
            if (destroyed) {
                throw createKernelDestroyedError();
            }
            const serverProfilesStore = reusedStores.serverProfiles?.raw || null;
            if (!reusedStores.serverProfiles?.setActiveProfile || !serverProfilesStore) {
                throw new Error('[ClientV2] No server profile adapter is attached');
            }
            const targetProfile = await serverProfilesStore.getUsableServer(normalizedProfileId);
            if (!targetProfile) {
                throw new Error(`[ClientV2] Unknown server profile: ${normalizedProfileId}`);
            }
            const nextProfile = Object.freeze({ ...targetProfile });
            const previousProfile = serverProfilesStore.getActiveServer?.() || null;
            const serverChanged = String(previousProfile?.id || '') !== normalizedProfileId;
            const shouldRefreshProfileContext = serverChanged || forceRefresh === true;
            if (!shouldRefreshProfileContext) {
                return store.getState().serverProfiles;
            }

            if (destroyed) {
                throw createKernelDestroyedError();
            }
            const commitActiveProfile = async () => {
                store.dispatch({
                    type: 'remote/reset',
                    payload: { reason: 'server-profile-changed' }
                });
                const updated = await reusedStores.serverProfiles.setActiveProfile(normalizedProfileId);
                if (!updated) {
                    throw new Error(`[ClientV2] Unknown server profile: ${normalizedProfileId}`);
                }
                const activeProfileId = String(serverProfilesStore.getActiveServer?.()?.id || '');
                if (destroyed) {
                    throw createKernelDestroyedError();
                }
                if (activeProfileId !== normalizedProfileId) {
                    throw new Error('[ClientV2] Server profile changed during serialized transition');
                }
            };
            await requireAuthSessionPresentationOwner().handleServerProfileSwitch(nextProfile, {
                forceRefresh: forceRefresh === true,
                commitActiveProfile
            });
            if (destroyed) {
                throw createKernelDestroyedError();
            }

            const serverSidebarManager = sessionEngines.getServerSidebarManager();
            serverSidebarManager?.syncSelectionFromStore?.();
            syncServerProfiles();
            applyRuntimeState(runtimeSyncCoordinator.syncNow());
            claimSessionState('client-v2-session-command:selectServerProfile');
            return store.getState().serverProfiles;
        });
        profileTransitionTail = transition.catch(() => undefined);
        return transition;
    };
    const sessionService = createSessionService({
        getDeviceIdentityManager: requireDeviceIdentityManager,
        electronBridge,
        waitForRuntimeReady,
        waitForRuntimeState,
        syncRuntimeState,
        webSocketClass,
        reusedStores,
        sessionSocketOwner,
        authSessionState,
        getAuthSessionPresentationOwner,
        markSignOutInFlight: () => authSessionState.markSignOutInFlight(),
        clearSignOutInFlight: () => authSessionState.clearSignOutInFlight(),
        getAccountAccessMode: () => runtimeManagers.getAccountAccessMode(),
        directoryCommands: {
            refreshRooms: async (socket, clientId) => {
                const roomDirectoryManager = sessionEngines.getRoomDirectoryManager();
                if (!roomDirectoryManager || typeof roomDirectoryManager.refreshRooms !== 'function') {
                    throw new Error('[ClientV2] RoomDirectoryManager.refreshRooms is required for directory refresh');
                }
                return await roomDirectoryManager.refreshRooms(socket, clientId);
            }
        },
        selectServerProfile: selectServerProfileCommand
    });
    const conversationHistoryOwner = createConversationHistoryOwner({
        conversationTransport,
        assertConversationOpenReady,
        getState: () => store.getState(),
        subscribe: (listener) => store.subscribe(listener),
        dispatch: (action) => store.dispatch(action),
        waitForState,
        scheduleTimeout,
        clearScheduledTimeout,
        browserRuntime,
        getTextRoomMlsEnrollmentDiagnostics: () => runtimeManagers.getTextRoomMlsEnrollmentDiagnostics(),
        pinEncryptedConversationRooms: async (roomIds) => {
            const roomDirectoryManager = sessionEngines.getRoomDirectoryManager();
            if (!roomDirectoryManager || typeof roomDirectoryManager.pinEncryptedRooms !== 'function') {
                throw new Error('[ClientV2] RoomDirectoryManager.pinEncryptedRooms is required for local room discovery');
            }
            return await roomDirectoryManager.pinEncryptedRooms(roomIds, sessionSocketOwner.getClientId());
        },
        logger: runtimeObject.appLogger || null
    });
    conversationHistoryOwner.start();
    disposers.push(() => conversationHistoryOwner.stop());
    const conversationService = createConversationService({
        conversationEventOwner,
        syncRuntimeState,
        conversationAdapters: {
            getRoomClassificationPins,
            applyListedRoomsSnapshot: async (room, authority) => {
                const owner = forumAuthorities.get(authority);
                const roomDirectoryManager = owner.roomDirectoryManager;
                if (!roomDirectoryManager || typeof roomDirectoryManager.upsertListedRoom !== 'function') {
                    throw new Error('[ClientV2] RoomDirectoryManager.upsertListedRoom is required for forum room creation');
                }
                const roomId = (room?.roomId || '');
                if (!roomId || room?.roomType !== 'forum') {
                    throw new Error('[ClientV2] Forum room creation requires canonical forum room DTO');
                }
                const isPublisherCurrent = () => isForumAuthorityCurrent(owner);
                const refused = () => Object.freeze({ outcome: 'refused', code: 'CLIENT_V2_SOCKET_CONNECTION_STALE', roomId });
                if (!isPublisherCurrent()) return refused();
                const result = await roomDirectoryManager.upsertListedRoom(room, owner.clientId, 'client-v2-forum-room-create', {
                    connectionGeneration: owner.connectionGeneration, isPublisherCurrent
                });
                return result === null ? refused() : result;
            }
        },
        conversationTransport,
        getState: () => store.getState(),
        dispatch: (action) => store.dispatch(action),
        waitForState,
        logger: runtimeObject.appLogger || null
    });
    const privateConversationBootstrapService = createPrivateConversationBootstrapService({
        conversationTransport,
        syncRuntimeState
    });
    const conversationMessageAssetService = createConversationMessageAssetService({
        conversationEventOwner,
        getRoomClassificationPins,
        conversationTransport,
        getState: () => store.getState(),
        waitForState,
        dispatch: (action) => store.dispatch(action)
    });
    const realtimeMediaService = createRealtimeMediaService({
        waitForE2eeDeviceIdentityReady,
        syncRuntimeState,
        getClientId: sessionSocketOwner.getClientId,
        getSocket: sessionSocketOwner.getSocket,
        mediaEngines,
        voiceRoomCommands
    });
    const roomDirectoryEventOwner = createRoomDirectoryEventOwner({
        socketGateway,
        roomEngines: {
            getRoomDirectoryManager: sessionEngines.getRoomDirectoryManager,
            getClientId: sessionSocketOwner.getClientId,
            getConnectionSocket: sessionSocketOwner.getSocket,
            refreshRooms: async (socket, clientId) => {
                const roomDirectoryManager = sessionEngines.getRoomDirectoryManager();
                if (!roomDirectoryManager || typeof roomDirectoryManager.refreshRooms !== 'function') {
                    throw new Error('[ClientV2] RoomDirectoryManager.refreshRooms is required for room directory event refresh');
                }
                return await roomDirectoryManager.refreshRooms(socket, clientId);
            },
            getActiveVoiceSession: mediaEngines.getActiveVoiceSession,
            retireVoiceRoomForAccessLoss: async ({ reason }) => {
                const result = await realtimeMediaService.retireVoiceRoomForAccessLoss({ reason });
                forceFreshRuntimeSync();
                return result;
            },
            presentVoiceSessionEnded: ({ reason }) => browserRuntime.showAlert(describeVoiceSessionEnded(reason).text)
        }
    });
    disposers.push(() => roomDirectoryEventOwner.stop());
    const ghostConsumerEventOwner = createGhostConsumerEventOwner({
        socketGateway,
        ghostEngines: {
            getActiveVoiceSession: mediaEngines.getActiveVoiceSession,
            getMultiRoomManager: mediaEngines.getMultiRoomManager,
            getConnectionSocket: sessionSocketOwner.getSocket,
            refreshRooms: async (socket) => {
                const roomDirectoryManager = sessionEngines.getRoomDirectoryManager();
                if (!roomDirectoryManager || typeof roomDirectoryManager.refreshRooms !== 'function') {
                    throw new Error('[ClientV2] RoomDirectoryManager.refreshRooms is required for ghost consumer event refresh');
                }
                return await roomDirectoryManager.refreshRooms(socket, sessionSocketOwner.getClientId());
            },
            dispatchProducerClosedEvent: ({ producerId, roomId = null }) => {
                browserRuntime.dispatchEvent(browserRuntime.createCustomEvent('producer-closed', {
                    detail: roomId ? { producerId, roomId } : { producerId }
                }));
            },
            webSocketOpenState: webSocketClass.OPEN
        }
    });
    disposers.push(() => ghostConsumerEventOwner.stop());
    let conversationShellOwner = null;
    const profileSessionEventOwner = createProfileSessionEventOwner({
        socketGateway,
        profileEngines: {
            applyServerMetadata: async (metadata, context = {}) => {
                const serverSidebarManager = sessionEngines.getServerSidebarManager();
                if (!serverSidebarManager || typeof serverSidebarManager.applyServerMetadata !== 'function') {
                    throw new Error('[ClientV2] ServerSidebarManager.applyServerMetadata is required for profile session events');
                }
                const connectionGeneration = context.connectionGeneration;
                socketGateway.assertConnectionGeneration(
                    connectionGeneration,
                    'profile session server metadata start'
                );
                await serverSidebarManager.applyServerMetadata(metadata, {
                    assertOperationLease: () => {
                        socketGateway.assertConnectionGeneration(
                            connectionGeneration,
                            'profile session server metadata'
                        );
                    }
                });
                socketGateway.assertConnectionGeneration(
                    connectionGeneration,
                    'profile session server metadata completion'
                );
            },
            getAuthProfileOwner: sessionEngines.getAuthProfileOwner,
            applyUserAvatarUpdateToConversationStore: (payload) => {
                conversationShellOwner?.applyUserAvatarUpdateToStore?.(payload);
            },
            applyUserDisplayNameUpdateToConversationStore: (payload) => {
                conversationShellOwner?.applyUserDisplayNameUpdateToStore?.(payload);
            },
            getCurrentUserId: authSessionState.getCurrentUserId,
            getActiveVoiceSession: mediaEngines.getActiveVoiceSession,
            getConnectionSocket: sessionSocketOwner.getSocket,
            refreshRooms: async (socket) => {
                const roomDirectoryManager = sessionEngines.getRoomDirectoryManager();
                if (!roomDirectoryManager || typeof roomDirectoryManager.refreshRooms !== 'function') {
                    throw new Error('[ClientV2] RoomDirectoryManager.refreshRooms is required for profile session event refresh');
                }
                return await roomDirectoryManager.refreshRooms(socket, sessionSocketOwner.getClientId());
            },
            dispatchProfileEvent: (eventName, detail) => {
                browserRuntime.dispatchEvent(browserRuntime.createCustomEvent(eventName, { detail }));
            },
            webSocketOpenState: webSocketClass.OPEN
        }
    });
    disposers.push(() => profileSessionEventOwner.stop());
    const notificationDeliveryService = createNotificationDeliveryService({
        browserRuntime,
        prefsStore: reusedStores.notifications?.raw || null,
        selectedAudioOutputState
    });
    disposers.push(() => notificationDeliveryService.destroy());
    const soundboardService = createSoundboardService({
        store,
        socketGateway,
        runtimeObject,
        browserRuntime,
        authSessionState,
        getActiveVoiceSession,
        selectedAudioOutputState
    });
    disposers.push(() => soundboardService.destroy());
    const bootstrapService = createBootstrapService({
        store,
        electronBridge,
        waitForRuntimeReady,
        syncRuntimeState,
        reusedStores,
        syncAllReusedStores,
        restorePersistedSession: sessionService.restorePersistedSession
    });

    // ── 5. Command registration ──────────────────────────────────────
    const rawCommands = registerKernelCommands({
        store,
        forceFreshRuntimeSync,
        claimSessionState,
        claimVoiceState,
        realtimeMediaEventOwner,
        claimScreenShareState,
        syncServerProfiles,
        syncUserVolumes,
        syncNotifications,
        reusedStores,
        runtimeManagers,
        electronBridge,
        browserRuntime,
        screenWatchPreferencesState,
        bootstrapService,
        sessionService,
        conversationHistoryOwner,
        openConversation: async (payload) => {
            if (!conversationNavigationOwner) {
                throw new Error('[ClientV2] conversation navigation owner is unavailable');
            }
            return await conversationNavigationOwner.openConversation(payload);
        },
        conversationService,
        conversationMessageAssetService,
        privateConversationBootstrapService,
        realtimeMediaService,
        notificationDeliveryService,
        soundboardService,
        selectServerProfileCommand
    });
    // ── 6. Trace, control/shell owners, public contract ──────────────────
    const commandTrace = createCommandTrace();
    commands = Object.fromEntries(
        Object.entries(rawCommands).map(([commandName, command]) => [
            commandName,
            commandTrace.wrap(commandName, command)
        ])
    );
    soundboardService.attachCommands(commands);
    soundboardService.start();
    const conversationSendReplyOwner = createConversationSendReplyOwner({
        store,
        commands,
        browserRuntime,
        logger: runtimeObject.appLogger,
        prepareConversationOpen: conversationHistoryOwner.prepareConversationOpen,
        ensureTextRoomMlsReadyForForeground: (roomId, reason) => runtimeManagers.ensureTextRoomMlsReadyForForeground(roomId, reason)
    });
    disposers.push(() => conversationSendReplyOwner.stop());
    const conversationControlOwner = createConversationControlOwner({
        store,
        loadLocalConversationHistory: conversationHistoryOwner.loadLocalConversationHistory,
        commands,
        socketGateway,
        browserRuntime,
        ensureTextRoomMlsReadyForForeground: (roomId, reason) => runtimeManagers.ensureTextRoomMlsReadyForForeground(roomId, reason)
    });
    disposers.push(() => conversationControlOwner.stop());
    conversationShellOwner = createConversationShellOwner({
        store,
        runtimeObject,
        browserRuntime,
        logger: runtimeObject.appLogger || null
    });
    disposers.push(() => conversationShellOwner.stop());
    conversationNavigationOwner = createConversationNavigationOwner({
        store,
        assertConversationAccess: conversationService.assertConversationAccess,
        commands,
        runtimeObject,
        browserRuntime,
        activateChatTab: async () => {
            if (typeof options.activateChatTab !== 'function') {
                throw new Error('[ClientV2] activateChatTab is required for conversation opens');
            }
            return await options.activateChatTab();
        },
        prepareConversationOpen: conversationHistoryOwner.prepareConversationOpen,
        prepareLocalConversationOpen: conversationHistoryOwner.prepareLocalConversationOpen,
        loadConversationSnapshot: conversationHistoryOwner.loadConversationSnapshot,
        loadLocalConversationHistory: conversationHistoryOwner.loadLocalConversationHistory,
        ensureTextRoomMlsReadyForForeground: (roomId, reason) => runtimeManagers.ensureTextRoomMlsReadyForForeground(roomId, reason),
        pendingOpenAnchorState: pendingRoomOpenAnchorState,
        logger: runtimeObject.appLogger || null
    });
    disposers.push(() => conversationNavigationOwner.stop());
    const conversationNotificationOwner = createConversationNotificationOwner({
        store,
        getState: () => store.getState(),
        notificationDeliveryService,
        browserRuntime,
        getListedRooms: () => {
            const roomDirectoryManager = sessionEngines.getRoomDirectoryManager();
            if (!roomDirectoryManager || typeof roomDirectoryManager.getRoomsData !== 'function') {
                throw new Error('[ClientV2] RoomDirectoryManager.getRoomsData is required for notification directory checks');
            }
            return roomDirectoryManager.getRoomsData();
        },
        openConversation: (payload) => conversationNavigationOwner.openConversation(payload)
    });
    disposers.push(() => conversationNotificationOwner.stop());

    const roomChatPolicyOwner = createRoomChatPolicyOwner({ store, browserRuntime, socketGateway, connectionReadyEventName: E2EE_SERVER_PROFILE_READY_EVENT, getChatPermissions: commands.getChatPermissions });
    disposers.push(() => roomChatPolicyOwner.stop());
    roomChatPolicyOwner.start();

    browserRuntime.addEventListener(E2EE_SERVER_PROFILE_READY_EVENT, handleE2eeServerProfileReady);
    browserRuntime.addEventListener('client-v2-text-room-mls-ready', wakeReadyRoomOutbox);
    disposers.push(socketGateway.subscribeInboundEvents(wakeEndedInvitationOutbox, { owner: 'client-v2-invitation-outbox', failureMode: 'blocking' }));
    browserRuntime.addEventListener(E2EE_DEVICE_IDENTITY_READY_EVENT, handleE2eeDeviceIdentityReadyForResync);
    browserRuntime.addEventListener(E2EE_DEVICE_LINKING_STATE_CHANGED_EVENT, refuseActiveConversationWhileUnlinked);
    browserRuntime.addEventListener(E2EE_SESSION_SIGNED_OUT_EVENT, handleE2eeSessionSignedOut);
    syncAllReusedStores();
    applyRuntimeState(runtimeSyncCoordinator.syncNow());

    return Object.freeze({
        store,
        commands,
        commandTrace,
        conversationHistoryOwner,
        ensureOutboxExecutionReady: conversationCryptoManager.ensureOutboxExecutionReady,
        conversationSendReplyOwner,
        conversationControlOwner,
        conversationShellOwner,
        conversationNavigationOwner,
        conversationEventOwner,
        realtimeMediaEventOwner,
        activeVoiceSessionEventOwner,
        roomDirectoryEventOwner,
        ghostConsumerEventOwner,
        profileSessionEventOwner,
        conversationTransport,
        conversationRenderer,
        conversationNotificationOwner,
        notificationDeliveryService,
        soundboardService,
        authSessionState,
        selectedAudioOutputState,
        roomDirectoryState,
        captureRuntimeState,
        screenSharePolicyState,
        capabilityGateState,
        screenWatchPreferencesState,
        logOutputConfigState,
        selectors: {
            getState: () => store.getState(),
            subscribe: (listener) => store.subscribe(listener),
            subscribeSelector: (selector, listener, equalityFn) => store.subscribeSelector(selector, listener, equalityFn)
        },
        markRuntimeReady() {
            return runtimeSyncCoordinator.markRuntimeReady();
        },
        beginShutdown,
        async destroy() {
            beginShutdown('destroyed');
            const errors = [];
            try { notificationDeliveryService.destroy(); } catch (error) { errors.push(error); }
            try { soundboardService.destroy(); } catch (error) { errors.push(error); }
            try { await cleanupTransaction.teardown(); } catch (error) { errors.push(error); }
            let receipt = null;
            try {
                receipt = await soundboardService.join();
                errors.push(...receipt.disposerFailures.map(failure => failure.error));
                errors.push(...receipt.bodyFailures.map(failure => failure.error));
                if (receipt.disposition === 'disposal-pending') {
                    errors.push(new Error('[ClientV2] Soundboard retirement has pending acquisitions or media operations'));
                }
            } catch (error) { errors.push(error); }
            let notificationReceipt = null;
            try {
                notificationReceipt = await notificationDeliveryService.join();
                errors.push(...notificationReceipt.disposerFailures.map(failure => failure.error));
                errors.push(...notificationReceipt.bodyFailures.map(failure => failure.error));
                if (notificationReceipt.disposition === 'disposal-pending') errors.push(new Error('[ClientV2] Notification retirement has pending acquisitions or media operations'));
            } catch (error) { errors.push(error); }
            if (errors.length) {
                const failure = new AggregateError([...new Set(errors)], '[ClientV2] App kernel retirement failed');
                failure.soundboardRetirement = receipt;
                failure.notificationRetirement = notificationReceipt;
                throw failure;
            }
            return receipt;
        }
    });
    } catch (error) {
        try {
            cleanupTransaction.teardownSync();
        } catch (cleanupError) {
            throw new AggregateError(
                [error, cleanupError],
                '[ClientV2] App kernel construction and rollback failed'
            );
        }
        throw error;
    }
}

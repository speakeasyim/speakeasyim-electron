import { createEncryptedRoomSyncPendingError } from '../../services/conversationCommandKernel.js';

export function createRuntimeManagerAccess(dependencies = {}) {
    if (typeof dependencies.getActiveVoiceSession !== 'function') {
        throw new Error('[ClientV2] Runtime manager access requires getActiveVoiceSession');
    }
    const runtimeManagers = dependencies.runtimeManagers;
    const requiredRuntimeManagerMethods = [
        'getRoomDirectoryManager',
        'getRenderedRoomOwner',
        'getAuthProfileOwner',
        'getAuthSessionPresentationOwner',
        'getSocketIngressDispatcher',
        'getChatUI',
        'getDeviceIdentityManager',
        'getDeviceLinkingManager',
        'getHistoryTransferManager',
        'getRecoveryBackupManager',
        'getRecoverySecurityPanel',
        'getSettingsPanelManager',
        'getWebcamControlManager',
        'getConnectionSocket',
        'getMLSGroupManager',
        'cancelTextRoomMlsEnrollment',
        'ensureTextRoomMlsReadyForForeground',
        'getTextRoomMlsEnrollmentDiagnostics',
        'getAccountAccessMode',
        'getConversationCryptoManager',
        'getMediaEncryptionManager',
        'getMediaTransformController',
        'getServerSidebarManager',
        'getCallManager',
        'getAudioDeviceManager',
        'getSharedMicManager',
        'getLoopbackManager',
        'getCaptureControlManager',
        'getCaptureProviderLifecycleOwner',
        'getScreenWatchManager',
        'getMultiRoomManager',
        'getRealtimeSession',
        'getSessionSocketConnectionOperations',
        'getSessionSocketServerSidebarOperations',
        'getSessionRuntimeSnapshot',
        'attachSessionRuntimeObservers'
    ];
    if (!runtimeManagers || typeof runtimeManagers !== 'object' || Array.isArray(runtimeManagers)) {
        throw new Error('[ClientV2] Runtime manager access requires runtimeManagers');
    }
    for (const methodName of requiredRuntimeManagerMethods) {
        if (typeof runtimeManagers[methodName] !== 'function') {
            throw new Error(`[ClientV2] Runtime manager access requires runtimeManagers.${methodName}()`);
        }
    }
    const getActiveVoiceSession = dependencies.getActiveVoiceSession;
    return Object.freeze({
        getRoomDirectoryManager: () => runtimeManagers.getRoomDirectoryManager() || null,
        getRenderedRoomOwner: () => runtimeManagers.getRenderedRoomOwner() || null,
        getAuthProfileOwner: () => runtimeManagers.getAuthProfileOwner() || null,
        getAuthSessionPresentationOwner: () => runtimeManagers.getAuthSessionPresentationOwner() || null,
        getSocketIngressDispatcher: () => runtimeManagers.getSocketIngressDispatcher() || null,
        getChatUI: () => runtimeManagers.getChatUI() || null,
        getDeviceIdentityManager: () => runtimeManagers.getDeviceIdentityManager() || null,
        getDeviceLinkingManager: () => runtimeManagers.getDeviceLinkingManager() || null,
        getHistoryTransferManager: () => runtimeManagers.getHistoryTransferManager() || null,
        getRecoveryBackupManager: () => runtimeManagers.getRecoveryBackupManager() || null,
        getRecoverySecurityPanel: () => runtimeManagers.getRecoverySecurityPanel() || null,
        getSettingsPanelManager: () => runtimeManagers.getSettingsPanelManager() || null,
        getWebcamControlManager: () => runtimeManagers.getWebcamControlManager() || null,
        getConnectionSocket: () => runtimeManagers.getConnectionSocket() || null,
        getMLSGroupManager: () => runtimeManagers.getMLSGroupManager() || null,
        cancelTextRoomMlsEnrollment: (reason) => runtimeManagers.cancelTextRoomMlsEnrollment(reason),
        ensureTextRoomMlsReadyForForeground: (roomId, reason) => runtimeManagers.ensureTextRoomMlsReadyForForeground(roomId, reason),
        getTextRoomMlsEnrollmentDiagnostics: () => runtimeManagers.getTextRoomMlsEnrollmentDiagnostics(),
        getAccountAccessMode: () => runtimeManagers.getAccountAccessMode(),
        getConversationCryptoManager: () => runtimeManagers.getConversationCryptoManager() || null,
        getMediaEncryptionManager: () => runtimeManagers.getMediaEncryptionManager() || null,
        getMediaTransformController: () => runtimeManagers.getMediaTransformController(),
        getServerSidebarManager: () => runtimeManagers.getServerSidebarManager() || null,
        getActiveVoiceSession: () => getActiveVoiceSession(),
        getCallManager: () => runtimeManagers.getCallManager() || null,
        getAudioDeviceManager: () => runtimeManagers.getAudioDeviceManager() || null,
        getSharedMicManager: () => runtimeManagers.getSharedMicManager() || null,
        getLoopbackManager: () => runtimeManagers.getLoopbackManager() || null,
        getCaptureControlManager: () => runtimeManagers.getCaptureControlManager() || null,
        getCaptureProviderLifecycleOwner: () => runtimeManagers.getCaptureProviderLifecycleOwner() || null,
        getScreenWatchManager: () => runtimeManagers.getScreenWatchManager() || null,
        getMultiRoomManager: () => runtimeManagers.getMultiRoomManager() || null,
        getRealtimeSession: () => runtimeManagers.getRealtimeSession(),
        getSessionRuntimeSnapshot: (snapshotOptions) => runtimeManagers.getSessionRuntimeSnapshot(snapshotOptions),
        attachSessionRuntimeObservers: (observerOptions) => runtimeManagers.attachSessionRuntimeObservers(observerOptions)
    });
}

export function createSessionEngineAdapters(runtimeManagers) {
    for (const methodName of ['getAuthSessionPresentationOwner', 'getAuthProfileOwner', 'getRoomDirectoryManager', 'getServerSidebarManager']) {
        if (typeof runtimeManagers?.[methodName] !== 'function') {
            throw new Error(`[ClientV2] Session engine adapters require runtimeManagers.${methodName}()`);
        }
    }
    return Object.freeze({
        getAuthSessionPresentationOwner: runtimeManagers.getAuthSessionPresentationOwner,
        getAuthProfileOwner: runtimeManagers.getAuthProfileOwner,
        getRoomDirectoryManager: runtimeManagers.getRoomDirectoryManager,
        getServerSidebarManager: runtimeManagers.getServerSidebarManager
    });
}

export function createRealtimeMediaEngineAdapters(runtimeManagers) {
    return Object.freeze({
        getActiveVoiceSession: runtimeManagers.getActiveVoiceSession,
        getCallManager: runtimeManagers.getCallManager,
        getCaptureProviderLifecycleOwner: runtimeManagers.getCaptureProviderLifecycleOwner,
        getScreenWatchManager: runtimeManagers.getScreenWatchManager,
        getMultiRoomManager: runtimeManagers.getMultiRoomManager
    });
}

export function createConversationCryptoManagerAdapter({
    runtimeManagers,
    waitForE2eeDeviceIdentityReady,
    requireE2eeSendReadiness,
    getTextRoomMlsEnrollmentDiagnostics
} = {}) {
    if (!runtimeManagers || typeof runtimeManagers.getConversationCryptoManager !== 'function') {
        throw new Error('[ClientV2] ConversationCryptoManager adapter requires runtimeManagers');
    }
    if (typeof waitForE2eeDeviceIdentityReady !== 'function') {
        throw new Error('[ClientV2] ConversationCryptoManager adapter requires waitForE2eeDeviceIdentityReady');
    }
    if (typeof requireE2eeSendReadiness !== 'function') {
        throw new Error('[ClientV2] ConversationCryptoManager adapter requires requireE2eeSendReadiness');
    }
    if (typeof getTextRoomMlsEnrollmentDiagnostics !== 'function') {
        throw new Error('[ClientV2] ConversationCryptoManager adapter requires getTextRoomMlsEnrollmentDiagnostics');
    }

    function requireConversationCryptoManager() {
        const manager = runtimeManagers.getConversationCryptoManager();
        if (!manager) {
            throw new Error('[ClientV2] ConversationCryptoManager is not initialized');
        }
        return manager;
    }

    async function runWithReadyIdentity(operation, roomId = null) {
        const manager = roomId ? requireConversationCryptoManager() : null;
        const roomLease = roomId ? manager.captureRoomOperationLease({ roomId }) : null;
        await waitForE2eeDeviceIdentityReady({ timeoutMs: 20000 });
        if (roomLease) {
            manager.assertRoomOperationLease(roomLease, 'after identity readiness');
        }
        return await operation(manager || requireConversationCryptoManager());
    }

    async function runEncryptedReadOrShell(roomId, operation) {
        const diagnostics = await waitForE2eeDeviceIdentityReady({
            timeoutMs: 20000,
            allowPendingLink: true,
            allowRecoveryRequired: true
        });
        if (diagnostics === null) {
            throw createEncryptedRoomSyncPendingError(roomId);
        }
        const readiness = await requireReadyTextRoomMls(roomId, 'encryptedRoomRead');
        if (readiness.outcome === 'refused') return readiness;
        return await operation(requireConversationCryptoManager());
    }

    async function runLocalReadOrShell(operation) {
        const identity = runtimeManagers.getDeviceIdentityManager();
        if (!identity || identity.getDiagnostics().status !== 'ready') {
            return Object.freeze({ outcome: 'unavailable', reason: 'identity-not-ready' });
        }
        return await operation(requireConversationCryptoManager());
    }

    async function requireReadyTextRoomMls(roomId, operation) {
        const normalizedRoomId = (roomId ?? '');
        if (!normalizedRoomId) {
            throw new Error(`[ClientV2] ${operation} requires roomId for MLS readiness`);
        }
        const diagnostics = getTextRoomMlsEnrollmentDiagnostics();
        const initialStatus = Array.isArray(diagnostics?.rooms)
            ? diagnostics.rooms.find((room) => room.roomId === normalizedRoomId) || null
            : null;
        let mlsGroupManager = runtimeManagers.getMLSGroupManager();
        let cachedState = typeof mlsGroupManager?.getCachedRoomConversationMlsState === 'function'
            ? mlsGroupManager.getCachedRoomConversationMlsState(normalizedRoomId)
            : null;
        const cachedGroupReady = Boolean(
            cachedState?.group?.mlsGroupId &&
            Number.isSafeInteger(Number(cachedState.group.epoch))
        );
        let ensuredGroup = null;
        if (initialStatus?.status !== 'ready' || !cachedGroupReady) {
            const ensured = await runtimeManagers.ensureTextRoomMlsReadyForForeground(normalizedRoomId, operation);
            if (ensured.outcome === 'refused') return ensured;
            ensuredGroup = ensured.value;
            mlsGroupManager = runtimeManagers.getMLSGroupManager();
            cachedState = typeof mlsGroupManager?.getCachedRoomConversationMlsState === 'function'
                ? mlsGroupManager.getCachedRoomConversationMlsState(normalizedRoomId)
                : null;
        }
                const readyGroup = cachedState?.group || ensuredGroup;
        if (!readyGroup?.mlsGroupId || !Number.isSafeInteger(Number(readyGroup.epoch))) {
            throw createEncryptedRoomSyncPendingError(normalizedRoomId);
        }
        return Object.freeze({ outcome: 'available', value: readyGroup });
    }

    return Object.freeze({
        async ensureOutboxExecutionReady(roomId, awaitRoomReadiness) {
            if (typeof awaitRoomReadiness !== 'function') throw new TypeError('[ClientV2] outbox readiness requires its room readiness bound');
            await waitForE2eeDeviceIdentityReady({ timeoutMs: 20000 });
            await requireE2eeSendReadiness(roomId);
            return await awaitRoomReadiness(requireReadyTextRoomMls(roomId, 'outbox-execution'));
        },
        async assertOpenConversationMlsReady(roomId) {
            const diagnostics = await waitForE2eeDeviceIdentityReady({
                timeoutMs: 20000,
                allowPendingLink: true,
                allowRecoveryRequired: true
            });
            if (diagnostics === null) {
                throw createEncryptedRoomSyncPendingError(roomId);
            }
            return await requireReadyTextRoomMls(roomId, 'openConversation');
        },
        async listLocalHistoryRooms() {
            return await runLocalReadOrShell((manager) => manager.listLocalHistoryRooms());
        },
        async loadLocalHistoryPage(request) {
            return await runLocalReadOrShell((manager) => manager.loadLocalHistoryPage(request));
        },
        async retryRetainedRoomMailbox(roomId) {
            return await runLocalReadOrShell((manager) => manager.retryRetainedRoomMailbox(roomId));
        },
        async loadLocalSnapshot(roomId, limit) {
            return await runLocalReadOrShell((manager) => manager.loadLocalSnapshot(roomId, limit));
        },
        async readLocalUnresolvedMessages(roomId) {
            return await runLocalReadOrShell((manager) => manager.readUnresolvedMessages(roomId));
        },
        async readUnresolvedMessages(roomId) {
            return await requireConversationCryptoManager().readUnresolvedMessages(roomId);
        },
        async loadSnapshot(roomId, limit, options = {}) {
            return await runEncryptedReadOrShell(
                roomId,
                (manager) => manager.loadSnapshot(roomId, limit, options)
            );
        },
        async replayDeliveredRoomEvents(roomId, options = {}) {
            return await runEncryptedReadOrShell(
                roomId,
                (manager) => manager.replayDeliveredRoomEvents(roomId, options)
            );
        },
        async loadHistoryPage(roomId, limit, anchorSequence, options = {}) {
            return await runEncryptedReadOrShell(
                roomId,
                (manager) => manager.loadHistoryPage(roomId, limit, anchorSequence, {
                    pageDirection: 'before',
                    preferCachedRoomContext: options.preferCachedRoomContext === true
                })
            );
        },
        async admitOperation(operation) { return await requireConversationCryptoManager().admitOperation(operation); },
        async listOutbox(options) { return await requireConversationCryptoManager().listOutbox(options); },
        async retryOperation(identity) { return await requireConversationCryptoManager().retryOperation(identity); },
        async discardOperation(identity) { return await requireConversationCryptoManager().discardOperation(identity); },
        async uploadFileAttachment(upload) { return await requireConversationCryptoManager().uploadFileAttachment(upload); },
        async sendMessage(roomId, message, metadata, clientEventId, deliveryTrace = null) {
            return await requireConversationCryptoManager().sendMessage(roomId, message, metadata, clientEventId, deliveryTrace);
        },
        async setTypingState(roomId, isTyping) {
            const normalizedRoomId = (roomId ?? '');
            const diagnostics = getTextRoomMlsEnrollmentDiagnostics();
            const roomStatus = Array.isArray(diagnostics?.rooms)
                ? diagnostics.rooms.find((room) => room.roomId === normalizedRoomId) || null
                : null;
            if (roomStatus && roomStatus.status !== 'ready') {
                console.debug('[ClientV2] encrypted typing skipped before room MLS readiness', {
                    source: 'client-v2-conversation-crypto-manager-adapter',
                    roomId: normalizedRoomId,
                    status: roomStatus.status,
                    reason: roomStatus.reason || null,
                    isTyping: isTyping === true
                });
                return null;
            }
            return await runWithReadyIdentity((manager) => manager.sendTypingState(roomId, isTyping));
        },
        async editMessage(messageId, message, metadata) {
            return await requireConversationCryptoManager().editMessage(messageId, message, metadata);
        },
        async deleteMessage(messageId, metadata) {
            return await requireConversationCryptoManager().deleteMessage(messageId, metadata);
        },
        async hideMessageForMe(messageId, metadata) {
            return await requireConversationCryptoManager().hideMessageForMe(messageId, metadata);
        },
        async addReaction(messageId, reaction, metadata, deliveryTrace = null) {
            return await requireConversationCryptoManager().addReaction(messageId, reaction, metadata, deliveryTrace);
        },
        async removeReaction(messageId, reaction, metadata) {
            return await requireConversationCryptoManager().removeReaction(messageId, reaction, metadata);
        },
        async createPoll(roomId, poll) { return await requireConversationCryptoManager().createPoll(roomId, poll); },
        async votePoll(messageId, optionIndex, metadata) {
            return await requireConversationCryptoManager().votePoll(messageId, optionIndex, metadata);
        },
        async markAsRead(roomId, lastReadMessageId) {
            return await runWithReadyIdentity((manager) => manager.markAsRead(roomId, lastReadMessageId));
        },
        async getUnreadCounts(roomIds, options = {}) {
            return await runWithReadyIdentity((manager) => manager.getUnreadCounts(roomIds, options));
        },
        async transferPrivateRoomOwnership(options = {}) {
            const roomId = (options.roomId ?? '');
            await waitForE2eeDeviceIdentityReady({ timeoutMs: 20000 });
            const readiness = await requireReadyTextRoomMls(roomId, 'transferPrivateRoomOwnership');
            if (readiness.outcome === 'refused') return readiness;
            return await requireConversationCryptoManager().transferPrivateRoomOwnership(options);
        },
        async deleteAttachment(attachmentId, metadata) {
            return await requireConversationCryptoManager().deleteAttachment(attachmentId, metadata);
        },
        getDiagnostics() {
            return requireConversationCryptoManager().getDiagnostics();
        }
    });
}

import { assertEndPendingPrivateRoomInviteRequest, assertPrivateRoomPendingInvitePageRequest } from '../../../../shared/chatDtoContract.mjs';
import { CANONICAL_COMMAND_NAMES } from '../createInitialAppState.js';
import { createUserByIdRecord, hasOwn, normalizeId } from '../appStore/internal.js';
import { createNotImplementedCommand } from './deliveryTrace.js';
import { normalizeRuntimeString } from './runtimeStatePrimitives.js';
import {
    rejectRoomCommandAliases,
    assertExactCommandPayload
} from './commandGuards.js';
import { mergeUsersForPresence } from './runtimeSocketTransport.js';
import { normalizePrivateRoomAdmissionTargetUserIds } from '../../../../shared/roomDtoContract.mjs';
import { assertPendingPrivateRoomInvitePageRequest } from '../../../../shared/chatDtoContract.mjs';
import { createRoomMlsReadinessChangedAction } from '../../services/conversationCommandKernel.js';
import { roomMlsStateAvailable } from '../../../../shared/e2eeDeliveryContract.mjs';
import { isRoomJoinLocalStateLost } from '../../shared/roomJoinFailureClassification.js';

export function registerKernelCommands({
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
    openConversation,
    conversationService,
    conversationMessageAssetService,
    privateConversationBootstrapService,
    realtimeMediaService,
    notificationDeliveryService,
    soundboardService,
    selectServerProfileCommand
}) {
    if (typeof openConversation !== 'function') {
        throw new Error('[ClientV2] registerKernelCommands requires openConversation');
    }
    const rawCommands = Object.fromEntries(
        CANONICAL_COMMAND_NAMES.map((commandName) => [commandName, createNotImplementedCommand(commandName)])
    );

    rawCommands.bootstrap = async ({ bootstrapSnapshot } = {}) => {
        return await bootstrapService.bootstrap({ bootstrapSnapshot });
    };

    rawCommands.selectServerProfile = async ({ profileId, forceRefresh = false } = {}) => {
        return await selectServerProfileCommand({ profileId, forceRefresh });
    };

    rawCommands.restorePersistedSession = async (options = {}) => {
        const restored = await sessionService.restorePersistedSession(options);
        forceFreshRuntimeSync();
        const session = claimSessionState('client-v2-session-command:restorePersistedSession');
        return Object.freeze({ outcome: restored.outcome, session });
    };

    rawCommands.disconnect = async ({ reason = 'manual-disconnect' } = {}) => {
        await sessionService.disconnect();
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:disconnect', {
            connectionStatus: 'disconnected'
        });
        store.dispatch({
            type: 'remote/reset',
            payload: {
                reason
            }
        });
        syncServerProfiles();
        return store.getState();
    };

    rawCommands.connect = async (options = {}) => {
        const previousActiveProfileId = store.getState().serverProfiles?.activeProfileId || null;
        const wasConnected = store.getState().session?.connectionStatus === 'connected';
        if (wasConnected &&
            options.profileId &&
            previousActiveProfileId &&
            String(previousActiveProfileId) !== String(options.profileId)) {
            store.dispatch({
                type: 'remote/reset',
                payload: {
                    reason: 'server-profile-changed'
                }
            });
        }
        await sessionService.connect(options);
        forceFreshRuntimeSync();
        return claimSessionState('client-v2-session-command:connect');
    };

    rawCommands.login = async (options = {}) => {
        await sessionService.login(options);
        forceFreshRuntimeSync();
        return claimSessionState('client-v2-session-command:login');
    };

    rawCommands.verifyTwoFactor = async (options = {}) => {
        await sessionService.verifyTwoFactor(options);
        forceFreshRuntimeSync();
        return claimSessionState('client-v2-session-command:verifyTwoFactor');
    };

    rawCommands.sendTwoFactorOtp = async (options = {}) => {
        return await sessionService.sendTwoFactorOtp(options);
    };

    rawCommands.enrollTwoFactor = async (options = {}) => {
        return await sessionService.enrollTwoFactor(options);
    };

    rawCommands.confirmTwoFactorEnrollment = async (options = {}) => {
        await sessionService.confirmTwoFactorEnrollment(options);
        forceFreshRuntimeSync();
        return claimSessionState('client-v2-session-command:confirmTwoFactorEnrollment');
    };

    rawCommands.disableTwoFactor = async (options = {}) => {
        await sessionService.disableTwoFactor(options);
        forceFreshRuntimeSync();
        return claimSessionState('client-v2-session-command:disableTwoFactor');
    };

    rawCommands.ensureVerifiedSession = async (options = {}) => {
        return await sessionService.ensureVerifiedSession(options);
    };

    rawCommands.registerAccount = async (options = {}) => {
        const result = await sessionService.registerAccount(options);
        forceFreshRuntimeSync();
        if (result?.authenticated === true) {
            claimSessionState('client-v2-session-command:registerAccount');
        }
        return {
            ...result,
            session: store.getState().session
        };
    };

    rawCommands.completeDesktopSocialSession = async (options = {}) => {
        await sessionService.completeDesktopSocialSession(options);
        forceFreshRuntimeSync();
        return claimSessionState('client-v2-session-command:completeDesktopSocialSession');
    };

    rawCommands.logout = async ({ reason = 'logout', ...options } = {}) => {
        const logoutResult = await sessionService.logout({
            ...options,
            reason
        });
        if (!logoutResult.superseded) {
            forceFreshRuntimeSync();
            claimSessionState('client-v2-session-command:logout', {
                authStatus: 'login-required',
                currentUser: null
            });
            store.dispatch({
                type: 'remote/reset',
                payload: {
                    reason
                }
            });
            syncServerProfiles();
        }
        if (logoutResult?.outcome === 'local-only-failure') {
            const error = new Error(logoutResult.error.message);
            error.code = logoutResult.error.code;
            error.logoutResult = logoutResult;
            throw error;
        }
        if (logoutResult?.outcome !== 'confirmed-revoked') {
            throw new Error('[ClientV2] SessionService returned an invalid logout result');
        }
        return Object.freeze({
            outcome: 'confirmed-revoked',
            superseded: logoutResult.superseded,
            session: store.getState().session
        });
    };

    rawCommands.refreshDirectory = async (options = {}) => {
        await sessionService.refreshDirectory(options);
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:refreshDirectory');
        return store.getState().directory;
    };

    rawCommands.listRoomMembers = async (options = {}) => {
        rejectRoomCommandAliases(options, 'listRoomMembers');
        return await conversationService.listRoomMembers(options);
    };

    rawCommands.renamePrivateRoom = async (options = {}) => {
        rejectRoomCommandAliases(options, 'renamePrivateRoom');
        return await conversationService.renamePrivateRoom(options);
    };
    rawCommands.grantRoomPolicyMember = async (options = {}) => {
        rejectRoomCommandAliases(options, 'grantRoomPolicyMember');
        return await conversationService.grantRoomPolicyMember(options);
    };

    rawCommands.removeRoomPolicyMember = async (options = {}) => {
        rejectRoomCommandAliases(options, 'removeRoomPolicyMember');
        return await conversationService.removeRoomPolicyMember(options);
    };

    rawCommands.openConversation = async (options = {}) => {
        rejectRoomCommandAliases(options, 'openConversation');
        const opened = await openConversation(options);
        if (opened.outcome === 'refused' || opened.outcome === 'unavailable') return opened;
        return roomMlsStateAvailable(store.getState().conversations);
    };

    rawCommands.ensureTextRoomMlsReady = async (options = {}) => {
        rejectRoomCommandAliases(options, 'ensureTextRoomMlsReady');
        const roomId = normalizeRuntimeString(options.roomId);
        if (!roomId) {
            throw new Error('[ClientV2] ensureTextRoomMlsReady requires roomId');
        }
        const reason = normalizeRuntimeString(options.reason) || 'text-room-mls-readiness';
        const result = await runtimeManagers.ensureTextRoomMlsReadyForForeground(roomId, reason);
        if (result.outcome === 'refused') return result;
        const group = result.value;
        return {
            roomId,
            group,
            diagnostics: runtimeManagers.getTextRoomMlsEnrollmentDiagnostics()
        };
    };

    rawCommands.loadConversationSnapshot = async (options = {}) => {
        rejectRoomCommandAliases(options, 'loadConversationSnapshot');
        const result = await conversationHistoryOwner.loadConversationSnapshot(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.loadConversationHistory = async (options = {}) => {
        rejectRoomCommandAliases(options, 'loadConversationHistory');
        const result = await conversationHistoryOwner.loadConversationHistory(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.setConversationTyping = async (options = {}) => {
        rejectRoomCommandAliases(options, 'setConversationTyping');
        const result = await conversationService.setConversationTyping(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().conversations;
    };

    rawCommands.sendMessage = async (options = {}) => {
        rejectRoomCommandAliases(options, 'sendMessage');
        return await conversationService.sendMessage(options);
    };

    rawCommands.retryPendingMessage = async (options = {}) => {
        rejectRoomCommandAliases(options, 'retryPendingMessage');
        const result = await conversationService.retryPendingMessage(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.discardPendingMessage = async (options = {}) => {
        rejectRoomCommandAliases(options, 'discardPendingMessage');
        const result = await conversationService.discardPendingMessage(options);
        if (result?.outcome === 'refused') return result;
        return store.getState().messages;
    };

    rawCommands.listUnverifiedUserRoots = async (options = {}) => {
        assertExactCommandPayload(options, 'listUnverifiedUserRoots', []);
        return runtimeManagers.getConversationCryptoManager().getVerificationRequiredUserRoots();
    };

    rawCommands.acceptUnverifiedUserRoot = async (options = {}) => {
        assertExactCommandPayload(options, 'acceptUnverifiedUserRoot', ['serverProfileId', 'userId', 'rootPublicKey', 'rootGeneration']);
        return await runtimeManagers.getConversationCryptoManager().acceptUnverifiedUserRoot(options);
    };

    rawCommands.editMessage = async (options = {}) => {
        rejectRoomCommandAliases(options, 'editMessage');
        const result = await conversationService.editMessage(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.deleteMessage = async (options = {}) => {
        rejectRoomCommandAliases(options, 'deleteMessage');
        const result = await conversationService.deleteMessage(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.deleteMessageForMe = async (options = {}) => {
        rejectRoomCommandAliases(options, 'deleteMessageForMe');
        const result = await conversationService.deleteMessageForMe(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.getChatPermissions = async (options = {}) => {
        rejectRoomCommandAliases(options, 'getChatPermissions');
        return await conversationService.getChatPermissions(options);
    };

    rawCommands.addReaction = async (options = {}) => {
        rejectRoomCommandAliases(options, 'addReaction');
        const result = await conversationService.addReaction(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.removeReaction = async (options = {}) => {
        rejectRoomCommandAliases(options, 'removeReaction');
        const result = await conversationService.removeReaction(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.markConversationRead = async (options = {}) => {
        rejectRoomCommandAliases(options, 'markConversationRead');
        const result = await conversationService.markConversationRead(options);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable' || result?.status === 'queued' || result?.status === 'indeterminate') return result;
        return store.getState().messages;
    };

    rawCommands.refreshConversationUnreadCounts = async (options = {}) => {
        rejectRoomCommandAliases(options, 'refreshConversationUnreadCounts');
        return await conversationService.refreshConversationUnreadCounts(options);
    };

    rawCommands.createPoll = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createPoll');
        return await conversationService.createPoll(options);
    };

    rawCommands.votePoll = async (options = {}) => {
        rejectRoomCommandAliases(options, 'votePoll');
        return await conversationService.votePoll(options);
    };

    rawCommands.getPollResults = async (options = {}) => {
        rejectRoomCommandAliases(options, 'getPollResults');
        return await conversationService.getPollResults(options);
    };

    rawCommands.searchUsers = async (options = {}) => {
        const users = await conversationService.searchUsers(options);
        const previousUsers = store.getState().users || {};
        const byId = createUserByIdRecord(previousUsers.byId);
        const allIds = Array.isArray(previousUsers.allIds)
            ? [...previousUsers.allIds]
            : [];

        for (const user of users) {
            const userId = normalizeId(user?.id);
            if (!userId) {
                continue;
            }

            const previous = hasOwn(byId, userId) ? byId[userId] : {};
            byId[userId] = {
                ...previous,
                ...user,
                id: userId,
                sources: Array.from(new Set([
                    ...(Array.isArray(previous.sources) ? previous.sources : []),
                    'client-v2-command-searchUsers'
                ]))
            };
            if (!allIds.includes(userId)) {
                allIds.push(userId);
            }
        }

        store.dispatch({
            type: 'users/synced',
            payload: {
                byId,
                allIds,
                loaded: true,
                source: 'client-v2-command-searchUsers',
                lastSearch: {
                    query: String(options.query || '').trim(),
                    limit: Number(options.limit || 10),
                    resultCount: users.length
                }
            }
        });

        return users;
    };

    rawCommands.searchPrivateRoomAddCandidates = async (options = {}) => {
        rejectRoomCommandAliases(options, 'searchPrivateRoomAddCandidates');
        const candidates = await conversationService.searchPrivateRoomAddCandidates(options);
        const previousUsers = store.getState().users || {};
        const byId = createUserByIdRecord(previousUsers.byId);
        const allIds = Array.isArray(previousUsers.allIds)
            ? [...previousUsers.allIds]
            : [];

        for (const user of candidates) {
            const userId = normalizeId(user?.id);
            if (!userId) {
                continue;
            }

            const previous = hasOwn(byId, userId) ? byId[userId] : {};
            byId[userId] = {
                ...previous,
                ...user,
                id: userId,
                sources: Array.from(new Set([
                    ...(Array.isArray(previous.sources) ? previous.sources : []),
                    'client-v2-command-searchPrivateRoomAddCandidates'
                ]))
            };
            if (!allIds.includes(userId)) {
                allIds.push(userId);
            }
        }

        store.dispatch({
            type: 'users/synced',
            payload: {
                byId,
                allIds,
                loaded: true,
                source: 'client-v2-command-searchPrivateRoomAddCandidates',
                lastSearch: {
                    roomId: (options.roomId || ''),
                    query: String(options.query || '').trim(),
                    limit: Number(options.limit || 10),
                    resultCount: candidates.length
                }
            }
        });

        return candidates;
    };

    rawCommands.endPendingPrivateRoomInvite = async options => {
        return await conversationService.endPendingPrivateRoomInvite(assertEndPendingPrivateRoomInviteRequest(options));
    };
    rawCommands.listPrivateRoomPendingInvites = async options => {
        return await conversationService.listPrivateRoomPendingInvites(assertPrivateRoomPendingInvitePageRequest(options));
    };

    rawCommands.listPendingPrivateRoomInvites = async (options = {}) => {
        rejectRoomCommandAliases(options, 'listPendingPrivateRoomInvites');
        return await conversationService.listPendingPrivateRoomInvites(
            assertPendingPrivateRoomInvitePageRequest(
                options,
                '[ClientV2] listPendingPrivateRoomInvites command'
            )
        );
    };

    rawCommands.joinPendingPrivateRoomInvite = async (options = {}) => {
        rejectRoomCommandAliases(options, 'joinPendingPrivateRoomInvite');
        const roomId = (options.roomId || '');
        const authorizationId = (options.authorizationId || '');
        if (!roomId || !authorizationId) {
            throw new Error('[ClientV2] joinPendingPrivateRoomInvite requires roomId and authorizationId');
        }
        const manager = runtimeManagers.getMLSGroupManager();
        if (!manager || typeof manager.joinPendingPrivateRoomInvite !== 'function') {
            throw new Error('[ClientV2] joinPendingPrivateRoomInvite requires MLSGroupManager pending invite join helper');
        }
        const group = await manager.joinPendingPrivateRoomInvite({ roomId, authorizationId });
        if (group.outcome === 'refused') return group;
        await sessionService.refreshDirectory({ timeoutMs: Number(options.timeoutMs || 15000) });
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:joinPendingPrivateRoomInvite');
        return {
            authorizationId,
            roomId: String(group?.roomId || ''),
            mlsGroupId: String(group?.mlsGroupId || ''),
            epoch: Number(group?.epoch || 0),
            latestSequence: Number(group?.latestSequence || 0)
        };
    };

    rawCommands.getOnlineUsers = async (options = {}) => {
        const users = await conversationService.getOnlineUsers(options);
        const state = store.getState();
        store.dispatch({
            type: 'users/synced',
            payload: mergeUsersForPresence(state.users || {}, users, options, state)
        });
        return users;
    };

    rawCommands.uploadFileAttachment = async (options = {}) => {
        rejectRoomCommandAliases(options, 'uploadFileAttachment');
        return await conversationMessageAssetService.uploadFileAttachment(options);
    };

    rawCommands.listMessageAttachments = async (options = {}) => {
        rejectRoomCommandAliases(options, 'listMessageAttachments');
        return await conversationMessageAssetService.listMessageAttachments(options);
    };

    rawCommands.deleteFileAttachment = async (options = {}) => {
        rejectRoomCommandAliases(options, 'deleteFileAttachment');
        return await conversationMessageAssetService.deleteFileAttachment(options);
    };

    rawCommands.requestLinkPreview = async (options = {}) => {
        rejectRoomCommandAliases(options, 'requestLinkPreview');
        return await conversationMessageAssetService.requestLinkPreview(options);
    };

    rawCommands.getForumSnapshot = async (options = {}) => {
        rejectRoomCommandAliases(options, 'getForumSnapshot');
        return await conversationService.getForumSnapshot(options);
    };

    rawCommands.createForumBoard = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createForumBoard');
        return await conversationService.createForumBoard(options);
    };

    rawCommands.updateForumBoard = async (options = {}) => {
        rejectRoomCommandAliases(options, 'updateForumBoard');
        return await conversationService.updateForumBoard(options);
    };

    rawCommands.deleteForumBoard = async (options = {}) => {
        rejectRoomCommandAliases(options, 'deleteForumBoard');
        return await conversationService.deleteForumBoard(options);
    };

    rawCommands.createForumThread = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createForumThread');
        return await conversationService.createForumThread(options);
    };

    rawCommands.updateForumThread = async (options = {}) => {
        rejectRoomCommandAliases(options, 'updateForumThread');
        return await conversationService.updateForumThread(options);
    };

    rawCommands.deleteForumThread = async (options = {}) => {
        rejectRoomCommandAliases(options, 'deleteForumThread');
        return await conversationService.deleteForumThread(options);
    };

    rawCommands.deleteForumMessage = async (options = {}) => {
        rejectRoomCommandAliases(options, 'deleteForumMessage');
        return await conversationService.deleteForumMessage(options);
    };

    rawCommands.getForumThreadSnapshot = async (options = {}) => {
        rejectRoomCommandAliases(options, 'getForumThreadSnapshot');
        return await conversationService.getForumThreadSnapshot(options);
    };

    rawCommands.loadForumThreadHistory = async (options = {}) => {
        rejectRoomCommandAliases(options, 'loadForumThreadHistory');
        return await conversationService.loadForumThreadHistory(options);
    };

    rawCommands.createForumReply = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createForumReply');
        return await conversationService.createForumReply(options);
    };

    rawCommands.createForumPollReply = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createForumPollReply');
        return await conversationService.createForumPollReply(options);
    };

    rawCommands.markForumThreadRead = async (options = {}) => {
        rejectRoomCommandAliases(options, 'markForumThreadRead');
        return await conversationService.markForumThreadRead(options);
    };

    rawCommands.getForumUnreadCounts = async (options = {}) => {
        rejectRoomCommandAliases(options, 'getForumUnreadCounts');
        return await conversationService.getForumUnreadCounts(options);
    };

    rawCommands.addForumReaction = async (options = {}) => {
        rejectRoomCommandAliases(options, 'addForumReaction');
        return await conversationService.addForumReaction(options);
    };

    rawCommands.removeForumReaction = async (options = {}) => {
        rejectRoomCommandAliases(options, 'removeForumReaction');
        return await conversationService.removeForumReaction(options);
    };

    rawCommands.createForumRoom = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createForumRoom');
        const room = await conversationService.createForumRoom(options);
        await sessionService.refreshDirectory({ timeoutMs: Number(options.timeoutMs || 15000) });
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:createForumRoom');
        return room;
    };

    rawCommands.reservePrivateConversation = async (options = {}) => {
        rejectRoomCommandAliases(options, 'reservePrivateConversation');
        const reservation = await privateConversationBootstrapService.reservePrivateConversation({
            memberUserIds: options.memberUserIds,
            name: options.name
        });
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:reservePrivateConversation');
        return reservation;
    };

    rawCommands.createReservedRoomAdmissionAuthorizationChallenges = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createReservedRoomAdmissionAuthorizationChallenges');
        const challengeSet = await privateConversationBootstrapService
            .createReservedRoomAdmissionAuthorizationChallenges(options);
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:createReservedRoomAdmissionAuthorizationChallenges');
        return challengeSet;
    };

    rawCommands.storeReservedRoomAdmissionAuthorizations = async (options = {}) => {
        rejectRoomCommandAliases(options, 'storeReservedRoomAdmissionAuthorizations');
        const stored = await privateConversationBootstrapService
            .storeReservedRoomAdmissionAuthorizations(options);
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:storeReservedRoomAdmissionAuthorizations');
        return stored;
    };

    rawCommands.createPrivateRoomAdmissionAuthorizationChallenges = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createPrivateRoomAdmissionAuthorizationChallenges');
        const challengeSet = await conversationService.createPrivateRoomAdmissionAuthorizationChallenges(options);
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:createPrivateRoomAdmissionAuthorizationChallenges');
        return challengeSet;
    };

    rawCommands.addPrivateRoomMember = async (options = {}) => {
        rejectRoomCommandAliases(options, 'addPrivateRoomMember');
        const result = await conversationService.addPrivateRoomMember(options);
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:addPrivateRoomMember');
        return result;
    };

    rawCommands.invitePrivateRoomMembers = async (options = {}) => {
        rejectRoomCommandAliases(options, 'invitePrivateRoomMembers');
        const roomId = (options.roomId || '');
        const targetUserIds = normalizePrivateRoomAdmissionTargetUserIds(
            options.targetUserIds,
            'invitePrivateRoomMembers.targetUserIds'
        );
        if (!roomId) {
            throw new Error('[ClientV2] invitePrivateRoomMembers requires roomId and targetUserIds');
        }
        const manager = runtimeManagers.getMLSGroupManager();
        if (
            !manager ||
            typeof manager.getCurrentDeviceId !== 'function' ||
            typeof manager.ensureRoomConversationGroup !== 'function' ||
            typeof manager.signRoomAdmissionAuthorizationChallenges !== 'function'
        ) {
            throw new Error('[ClientV2] invitePrivateRoomMembers requires MLSGroupManager signing helpers');
        }
        const ownerDeviceId = manager.getCurrentDeviceId();
        const ensured = await manager.ensureRoomConversationGroup(roomId);
        if (ensured.outcome === 'refused') return ensured;
        const ownerGroup = ensured.value;
        const expectedMlsGroupId = (ownerGroup?.mlsGroupId || '');
        if (!expectedMlsGroupId) {
            throw new Error('[ClientV2] invitePrivateRoomMembers requires a current MLS group');
        }
        const challengeSet = await conversationService.createPrivateRoomAdmissionAuthorizationChallenges({
            roomId,
            ownerDeviceId,
            targetUserIds,
            expectedMlsGroupId
        });
        const signedRoomAdmissionAuthorizations = await manager.signRoomAdmissionAuthorizationChallenges({
            roomId,
            expectedMlsGroupId,
            ownerUserId: challengeSet.ownerUserId,
            ownerDeviceId,
            expectedTargets: targetUserIds,
            challenges: challengeSet.challenges
        });
        if (signedRoomAdmissionAuthorizations.outcome === 'refused') return signedRoomAdmissionAuthorizations;
        const result = await conversationService.addPrivateRoomMember({
            roomId,
            ownerDeviceId,
            signedRoomAdmissionAuthorizations
        });
        await sessionService.refreshDirectory({ timeoutMs: Number(options.timeoutMs || 15000) });
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:invitePrivateRoomMembers');
        return result;
    };

    rawCommands.preparePrivateRoomPurge = async (options = {}) => {
        rejectRoomCommandAliases(options, 'preparePrivateRoomPurge');
        const result = await conversationService.preparePrivateRoomPurge(options);
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:preparePrivateRoomPurge');
        return result;
    };

    rawCommands.confirmPrivateRoomPurge = async (options = {}) => {
        rejectRoomCommandAliases(options, 'confirmPrivateRoomPurge');
        const manager = runtimeManagers.getMLSGroupManager();
        if (!manager || typeof manager.signPrivateRoomPurgeConfirmation !== 'function') {
            throw new Error('[ClientV2] confirmPrivateRoomPurge requires MLSGroupManager.signPrivateRoomPurgeConfirmation');
        }
        const proof = await manager.signPrivateRoomPurgeConfirmation({
            roomId: options.roomId,
            purgeOperationId: options.purgeOperationId,
            confirmationPayload: options.confirmationPayload
        });
        const result = await conversationService.confirmPrivateRoomPurge({
            roomId: options.roomId,
            purgeOperationId: options.purgeOperationId,
            proof
        });
        await sessionService.refreshDirectory({ timeoutMs: Number(options.timeoutMs || 15000) });
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:confirmPrivateRoomPurge');
        return result;
    };

    rawCommands.removePrivateRoomMember = async (options = {}) => {
        rejectRoomCommandAliases(options, 'removePrivateRoomMember');
        const manager = runtimeManagers.getMLSGroupManager();
        if (!manager || typeof manager.removeRoomConversationMember !== 'function') {
            throw new Error('[ClientV2] removePrivateRoomMember requires MLSGroupManager.removeRoomConversationMember');
        }
        const result = await manager.removeRoomConversationMember({
            roomId: options.roomId,
            targetUserId: options.targetUserId
        });
        if (result.outcome === 'refused') return result;
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:removePrivateRoomMember');
        return result;
    };

    rawCommands.leavePrivateRoom = async (options = {}) => {
        rejectRoomCommandAliases(options, 'leavePrivateRoom');
        const manager = runtimeManagers.getMLSGroupManager();
        if (!manager || typeof manager.selfLeaveRoomConversation !== 'function') {
            throw new Error('[ClientV2] leavePrivateRoom requires MLSGroupManager.selfLeaveRoomConversation');
        }
        let result;
        try {
            result = await manager.selfLeaveRoomConversation({
                roomId: options.roomId
            });
            if (result.outcome === 'refused') return result;
        } catch (error) {
            const code = String(error?.code || '');
            if (code !== 'PRIVATE_ROOM_OWNER_SELF_LEAVE_REQUIRES_SIGNED_TRANSITION') {
                throw error;
            }
            if (!conversationService || typeof conversationService.preparePrivateRoomPurge !== 'function') {
                throw new Error('[ClientV2] leavePrivateRoom requires preparePrivateRoomPurge for zero-crypto leave');
            }
            const preparedPurge = await conversationService.preparePrivateRoomPurge({
                roomId: options.roomId
            });
            result = {
                ...preparedPurge,
                outcome: 'would_purge',
                leaveErrorCode: code
            };
        }
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:leavePrivateRoom');
        return result;
    };

    rawCommands.createPrivateConversation = async (options = {}) => {
        rejectRoomCommandAliases(options, 'createPrivateConversation');
        const manager = runtimeManagers.getMLSGroupManager();
        if (
            !manager
            || typeof manager.getCurrentUserId !== 'function'
            || typeof manager.getCurrentDeviceId !== 'function'
            || typeof manager.createReservedPrivateConversationBootstrap !== 'function'
            || typeof manager.signRoomAdmissionAuthorizationChallenges !== 'function'
        ) {
            throw new Error('[ClientV2] createPrivateConversation requires MLSGroupManager private-room bootstrap helpers');
        }
        const reservation = await privateConversationBootstrapService.reservePrivateConversation({
            memberUserIds: options.memberUserIds,
            name: options.name
        });
        const ownerUserId = manager.getCurrentUserId();
        const ownerDeviceId = manager.getCurrentDeviceId();
        const expectedTargets = [
            ownerUserId,
            ...reservation.invitees.map((invitee) => invitee.userId)
        ];
        const challengeSet = await privateConversationBootstrapService
            .createReservedRoomAdmissionAuthorizationChallenges({
                roomId: reservation.roomId,
                reserveOperationId: reservation.reserveOperationId,
                ownerUserId,
                ownerDeviceId,
                expectedMlsGroupId: reservation.mlsGroupId,
                expectedReservations: [
                    {
                        userId: ownerUserId,
                        authorizationId: reservation.ownerAuthorizationId
                    },
                    ...reservation.invitees
                ]
            });
        const signedRoomAdmissionAuthorizations = await manager.signRoomAdmissionAuthorizationChallenges({
            roomId: reservation.roomId,
            expectedMlsGroupId: reservation.mlsGroupId,
            ownerUserId,
            ownerDeviceId,
            expectedTargets,
            challenges: challengeSet.challenges,
            initialOwnerAuthority: true
        });
        if (signedRoomAdmissionAuthorizations.outcome === 'refused') return signedRoomAdmissionAuthorizations;
        await privateConversationBootstrapService.storeReservedRoomAdmissionAuthorizations({
            roomId: reservation.roomId,
            reserveOperationId: reservation.reserveOperationId,
            authorizationOperationId: crypto.randomUUID(),
            ownerDeviceId,
            signedRoomAdmissionAuthorizations
        });
        const bootstrap = await manager.createReservedPrivateConversationBootstrap({
            roomId: reservation.roomId,
            mlsGroupId: reservation.mlsGroupId,
            authorizationId: reservation.ownerAuthorizationId
        });
        if (bootstrap.outcome === 'refused') return bootstrap;
        await sessionService.refreshDirectory({ timeoutMs: Number(options.timeoutMs || 15000) });
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:createPrivateConversation');
        const room = store.getState().directory.rooms.find((entry) => entry.roomId === reservation.roomId);
        if (!room) {
            throw new Error('[ClientV2] Committed private conversation is missing from the refreshed directory');
        }
        return room;
    };

    rawCommands.transferPrivateRoomOwnership = async (options = {}) => {
        rejectRoomCommandAliases(options, 'transferPrivateRoomOwnership');
        const result = await conversationService.transferPrivateRoomOwnership(options);
        await sessionService.refreshDirectory({ timeoutMs: Number(options.timeoutMs || 15000) });
        forceFreshRuntimeSync();
        claimSessionState('client-v2-session-command:transferPrivateRoomOwnership');
        return result;
    };

    rawCommands.joinVoiceRoom = async (options = {}) => {
        rejectRoomCommandAliases(options, 'joinVoiceRoom');
        let result;
        try {
            result = await realtimeMediaService.joinVoiceRoom(options);
        } catch (error) {
            forceFreshRuntimeSync();
            const joinRoomId = (options.roomId || '');
            const existingConversation = joinRoomId
                ? store.getState().conversations?.byId?.[joinRoomId] || null
                : null;
            if (existingConversation?.encryptionMode === 'mls_v2' && isRoomJoinLocalStateLost(error)) {
                store.dispatch(createRoomMlsReadinessChangedAction({
                    roomId: joinRoomId,
                    status: 'local_state_lost',
                    reason: 'join-voice-room',
                    error,
                    source: 'client-v2-kernel-command'
                }));
            }
            throw error;
        }
        forceFreshRuntimeSync();
        return result;
    };

    rawCommands.leaveVoiceRoom = async (options = {}) => {
        rejectRoomCommandAliases(options, 'leaveVoiceRoom');
        const result = await realtimeMediaService.leaveVoiceRoom(options);
        forceFreshRuntimeSync();
        return result;
    };

    rawCommands.startConversationCall = async (options = {}) => {
        rejectRoomCommandAliases(options, 'startConversationCall');
        const transition = await realtimeMediaService.startConversationCall(options);
        return realtimeMediaEventOwner.applyConversationCallTransition(
            'client-v2-media-command:startConversationCall',
            transition
        );
    };

    rawCommands.acceptConversationCall = async (options = {}) => {
        rejectRoomCommandAliases(options, 'acceptConversationCall');
        const callId = (store.getState().conversationCalls?.activeCall?.callId) || null;
        if (callId) {
            realtimeMediaEventOwner.applyConversationCallPhase(
                'client-v2-media-command:acceptConversationCall:start',
                'joining',
                callId
            );
        }
        try {
            const transition = await realtimeMediaService.acceptConversationCall(options);
            return realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:acceptConversationCall',
                transition
            );
        } catch (error) {
            realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:acceptConversationCall:failed',
                { kind: 'clear-active', callId }
            );
            throw error;
        }
    };

    rawCommands.declineConversationCall = async (options = {}) => {
        rejectRoomCommandAliases(options, 'declineConversationCall');
        const callId = store.getState().conversationCalls.activeCall?.callId ?? null;
        try {
            const transition = await realtimeMediaService.declineConversationCall(options);
            return realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:declineConversationCall',
                transition
            );
        } catch (error) {
            realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:declineConversationCall:failed',
                { kind: 'clear-active', callId }
            );
            throw error;
        }
    };

    rawCommands.joinConversationCall = async (options = {}) => {
        rejectRoomCommandAliases(options, 'joinConversationCall');
        const callId = (options.callId) || null;
        if (callId && store.getState().conversationCalls?.activeCallsById?.[callId]) {
            realtimeMediaEventOwner.applyConversationCallPhase(
                'client-v2-media-command:joinConversationCall:start',
                'joining',
                callId
            );
        }
        try {
            const transition = await realtimeMediaService.joinConversationCall(options);
            return realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:joinConversationCall',
                transition
            );
        } catch (error) {
            realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:joinConversationCall:failed',
                { kind: 'clear-active', callId }
            );
            throw error;
        }
    };

    rawCommands.leaveConversationCall = async (options = {}) => {
        rejectRoomCommandAliases(options, 'leaveConversationCall');
        const callId = (store.getState().conversationCalls?.activeCall?.callId) || null;
        try {
            const transition = await realtimeMediaService.leaveConversationCall(options);
            return realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:leaveConversationCall',
                transition
            );
        } catch (error) {
            realtimeMediaEventOwner.applyConversationCallTransition(
                'client-v2-media-command:leaveConversationCall:failed',
                { kind: 'clear-active', callId }
            );
            throw error;
        }
    };

    rawCommands.getActiveConversationCalls = async (options = {}) => {
        rejectRoomCommandAliases(options, 'getActiveConversationCalls');
        const calls = await realtimeMediaService.getActiveConversationCalls(options);
        return realtimeMediaEventOwner.replaceConversationCallList(
            'client-v2-media-command:getActiveConversationCalls',
            calls,
            { activeCallId: store.getState().conversationCalls?.activeCall?.callId || null }
        );
    };

    rawCommands.startScreenShare = async (options = {}) => {
        rejectRoomCommandAliases(options, 'startScreenShare');
        const receipt = await realtimeMediaService.startScreenShare(options);
        forceFreshRuntimeSync();
        return receipt;
    };

    rawCommands.stopScreenShare = async (options = {}) => {
        rejectRoomCommandAliases(options, 'stopScreenShare');
        const receipt = await realtimeMediaService.stopScreenShare(options);
        forceFreshRuntimeSync();
        return receipt;
    };

    rawCommands.watchScreenShare = async (options = {}) => {
        rejectRoomCommandAliases(options, 'watchScreenShare');
        const receipt = await realtimeMediaService.watchScreenShare({
            ...options,
            requestedVideoLayers: options.requestedVideoLayers
                || screenWatchPreferencesState.getDefaultRequestedVideoLayers()
        });
        forceFreshRuntimeSync();
        return receipt;
    };

    rawCommands.unwatchScreenShare = async (options = {}) => {
        rejectRoomCommandAliases(options, 'unwatchScreenShare');
        await realtimeMediaService.unwatchScreenShare(options);
        forceFreshRuntimeSync();
        return claimScreenShareState('client-v2-media-command:unwatchScreenShare');
    };

    rawCommands.setAudioInput = async ({ deviceId = '' } = {}) => {
        const normalizedDeviceId = String(deviceId || '');
        await electronBridge.setPreference('audioInput', normalizedDeviceId);
        store.dispatch({
            type: 'preferences/synced',
            payload: {
                audioInputId: normalizedDeviceId
            }
        });
        return store.getState().preferences;
    };

    rawCommands.setAudioOutput = async ({ deviceId = '' } = {}) => {
        const normalizedDeviceId = String(deviceId || '');
        await electronBridge.setPreference('audioOutput', normalizedDeviceId);
        await notificationDeliveryService.setOutputDevice(normalizedDeviceId);
        browserRuntime.dispatchEvent(browserRuntime.createCustomEvent('selectedAudioOutputChanged', {
            detail: { deviceId: normalizedDeviceId }
        }));
        store.dispatch({
            type: 'preferences/synced',
            payload: {
                audioOutputId: normalizedDeviceId
            }
        });
        return store.getState().preferences;
    };

    rawCommands.setUserVolume = async ({ userId, serverProfileId, volumeLevel, isMuted = false } = {}) => {
        if (!userId) {
            throw new Error('[ClientV2] setUserVolume requires userId');
        }
        if (!serverProfileId) {
            throw new Error('[ClientV2] setUserVolume requires serverProfileId');
        }

        if (!reusedStores.userVolumes?.set) {
            throw new Error('[ClientV2] No user volume adapter is attached');
        }

        await reusedStores.userVolumes.set({
            userId: String(userId),
            serverProfileId: String(serverProfileId),
            volumeLevel: Number(volumeLevel),
            isMuted: isMuted === true
        });
        syncUserVolumes();
        return store.getState().userVolumes;
    };

    rawCommands.setNotificationPref = async (options = {}) => {
        assertExactCommandPayload(options, 'setNotificationPref', ['roomId', 'eventName', 'enabled', 'volume']);
        const { roomId, eventName, enabled, volume } = options;
        if (!roomId || !eventName) {
            throw new Error('[ClientV2] setNotificationPref requires roomId and eventName');
        }

        if (!reusedStores.notifications?.set) {
            throw new Error('[ClientV2] No notification preference adapter is attached');
        }

        await reusedStores.notifications.set(roomId, 'text', eventName, enabled, volume);
        syncNotifications();
        return store.getState().notifications;
    };

    rawCommands.refreshSoundboard = async (options = {}) => {
        await soundboardService.refreshSoundboard(options);
        return store.getState().soundboard;
    };

    rawCommands.triggerSoundboardSound = async (options = {}) => {
        return await soundboardService.triggerSoundboardSound(options);
    };

    rawCommands.uploadSoundboardSound = async (options = {}) => {
        return await soundboardService.uploadSoundboardSound(options);
    };

    rawCommands.deleteSoundboardSound = async (options = {}) => {
        return await soundboardService.deleteSoundboardSound(options);
    };

    rawCommands.updateSoundboardSettings = async (options = {}) => {
        return await soundboardService.updateSoundboardSettings(options);
    };

    rawCommands.setSoundboardPanelVisible = async (options = {}) => {
        return soundboardService.setSoundboardPanelVisible(options);
    };

    return rawCommands;
}

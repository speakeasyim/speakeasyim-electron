import { createUserByIdRecord } from './appStore/internal.js';

export const CANONICAL_STATE_SLICES = Object.freeze([
    'bootstrap',
    'serverProfiles',
    'session',
    'directory',
    'users',
    'conversations',
    'forums',
    'messages',
    'voice',
    'conversationCalls',
    'screenShares',
    'soundboard',
    'preferences',
    'notifications',
    'mediaDevices',
    'userVolumes',
    'diagnostics',
    'ui'
]);

export const CANONICAL_COMMAND_NAMES = Object.freeze([
    'bootstrap',
    'selectServerProfile',
    'restorePersistedSession',
    'connect',
    'disconnect',
    'login',
    'verifyTwoFactor',
    'sendTwoFactorOtp',
    'enrollTwoFactor',
    'confirmTwoFactorEnrollment',
    'disableTwoFactor',
    'ensureVerifiedSession',
    'registerAccount',
    'completeDesktopSocialSession',
    'logout',
    'refreshDirectory',
    'openConversation',
    'loadConversationHistory',
    'setConversationTyping',
    'sendMessage',
    'editMessage',
    'deleteMessage',
    'deleteMessageForMe',
    'getChatPermissions',
    'addReaction',
    'removeReaction',
    'markConversationRead',
    'refreshConversationUnreadCounts',
    'createPoll',
    'votePoll',
    'getPollResults',
    'searchUsers',
    'searchPrivateRoomAddCandidates',
    'listPendingPrivateRoomInvites',
    'endPendingPrivateRoomInvite',
    'listPrivateRoomPendingInvites',
    'joinPendingPrivateRoomInvite',

    'getOnlineUsers',
    'uploadFileAttachment',
    'listMessageAttachments',
    'deleteFileAttachment',
    'requestLinkPreview',
    'getForumSnapshot',
    'createForumBoard',
    'updateForumBoard',
    'deleteForumBoard',
    'createForumThread',
    'updateForumThread',
    'deleteForumThread',
    'deleteForumMessage',
    'getForumThreadSnapshot',
    'loadForumThreadHistory',
    'createForumReply',
    'createForumPollReply',
    'markForumThreadRead',
    'getForumUnreadCounts',
    'addForumReaction',
    'removeForumReaction',
    'createForumRoom',
    'reservePrivateConversation',
    'createReservedRoomAdmissionAuthorizationChallenges',
    'storeReservedRoomAdmissionAuthorizations',
    'createPrivateRoomAdmissionAuthorizationChallenges',
    'addPrivateRoomMember',
    'invitePrivateRoomMembers',
    'removePrivateRoomMember',
    'leavePrivateRoom',


    'preparePrivateRoomPurge',
    'confirmPrivateRoomPurge',
    'createPrivateConversation',
    'renamePrivateRoom',
    'transferPrivateRoomOwnership',
    'joinVoiceRoom',
    'leaveVoiceRoom',
    'startConversationCall',
    'acceptConversationCall',
    'declineConversationCall',
    'joinConversationCall',
    'leaveConversationCall',
    'getActiveConversationCalls',
    'startScreenShare',
    'stopScreenShare',
    'watchScreenShare',
    'unwatchScreenShare',
    'setAudioInput',
    'setAudioOutput',
    'setUserVolume',
    'setNotificationPref',
    'refreshSoundboard',
    'triggerSoundboardSound',
    'uploadSoundboardSound',
    'deleteSoundboardSound',
    'updateSoundboardSettings',
    'setSoundboardPanelVisible'
]);

export function createRemoteState() {
    return {
        directory: {
            rooms: [],
            classificationRefusedRooms: [],
            directMessages: [],
            lastListedAt: null,
            lastHydratedAt: null
        },
        users: {
            byId: createUserByIdRecord(),
            allIds: [],
            loaded: false,
            source: 'uninitialized'
        },
        conversations: {
            byId: {},
            order: [],
            activeRoomId: null,
            typingByRoomId: {}
        },
        forums: {
            byRoomId: {},
            activeRoomId: null,
            activeBoardIdByRoomId: {},
            activeThreadIdByRoomId: {},
            unreadByRoomId: {},
            revision: 0,
            source: 'uninitialized',
            owner: 'uninitialized',
            lastEvent: null
        },
        messages: {
            byRoomId: {},
            pendingByRoomId: {},
            mutationIndexByRoomId: {},
            revision: 0,
            mutationRevisionByRoomId: {},
            source: 'uninitialized',
            owner: 'uninitialized',
            lastEvent: null,
            invalidEventCount: 0,
            acceptedEventCount: 0,
        },
        voice: {
            activeRoomId: null,
            state: 'idle',
            owner: 'uninitialized',
            source: 'uninitialized',
            engineTelemetry: null,
            retirements: []
        },
        conversationCalls: {
            activeCall: null,
            incomingCall: null,
            activeCallsById: {},
            activeCallIds: [],
            owner: 'uninitialized',
            source: 'uninitialized'
        },
        screenShares: {
            localShare: null,
            watchedByProducerId: {},
            owner: 'uninitialized',
            source: 'uninitialized',
            engineTelemetry: null
        },
        soundboard: {
            currentRoomId: null,
            soundsById: {},
            soundIds: [],
            settings: null,
            loaded: false,
            panelVisible: false,
            owner: 'uninitialized',
            source: 'uninitialized',
            lastEvent: null,
            lastRefreshedAt: null,
            lastTriggeredSoundId: null,
            lastTriggeredBy: null,
            lastTriggeredAt: null,
            lastUploadedSoundId: null,
            lastDeletedSoundId: null,
            engineTelemetry: null
        }
    };
}

export function createInitialAppState() {
    const remoteState = createRemoteState();

    return {
        bootstrap: {
            status: 'idle',
            ready: false,
            startedAt: null,
            completedAt: null,
            error: null,
            remoteResetCount: 0,
            snapshotSource: null,
            snapshotSchemaVersion: null,
        },
        serverProfiles: {
            profiles: [],
            activeProfileId: null,
            pendingRemovalProfileId: null,
            removalStatus: 'idle',
            source: 'uninitialized'
        },
        session: {
            connectionStatus: 'idle',
            authStatus: 'unknown',
            currentUser: null,
            serverUrl: null,
            runtimeReady: false,
            clientId: null,
            lastWelcomeAt: null,
            lastError: null,
            owner: 'uninitialized',
            source: 'uninitialized',
            engineTelemetry: null
        },
        ...remoteState,
        preferences: {
            theme: null,
            activeServerProfileId: null,
            audioInputId: '',
            audioOutputId: '',
            pushToTalkKey: null,
            raw: {}
        },
        notifications: {
            rows: [],
            loaded: false,
            source: 'uninitialized'
        },
        mediaDevices: {
            selectedAudioInputId: '',
            selectedAudioOutputId: '',
            availableInputs: [],
            availableOutputs: []
        },
        userVolumes: {
            byScopedUserId: {},
            loaded: false,
            source: 'uninitialized',
            keyStrategy: 'unknown'
        },
        diagnostics: {
            fatalError: null,
            warnings: []
        },
        ui: {
            chatShell: {
                searchByRoomId: {},
                rendering: {
                    roomId: null,
                    filteredMessageCount: 0,
                    totalMessageCount: 0,
                    emptyFallbackVisible: false,
                    source: 'uninitialized',
                    owner: 'uninitialized',
                    updatedAt: null
                },
                replyQuote: null,
                unreadByRoom: {},
                mentionByRoom: {},
                badgesByRoom: {},
                profileUpdates: {
                    count: 0,
                    lastUserId: null,
                    lastFields: [],
                    updatedAt: null
                },
                diagnostics: {
                    source: 'client-v2-conversation-shell-owner',
                    owner: 'client-v2-conversation-shell-owner',
                    installedTargets: [],
                    lastAction: null,
                    updatedAt: null
                },
                navigationDiagnostics: {
                    source: 'client-v2-conversation-navigation-owner',
                    owner: 'client-v2-conversation-navigation-owner',
                    installedTargets: [],
                    lastAction: null,
                    updatedAt: null
                }
            }
        }
    };
}

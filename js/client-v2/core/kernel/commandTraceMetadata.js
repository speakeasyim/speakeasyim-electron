const COMMAND_TRACE_LIMIT = 500;
const SENDER_COMMAND_TRACE_KEY = '__speakeasyDeliverySenderCommandTrace';
const SENDER_COMMAND_OPERATION_TYPES = Object.freeze({
    sendMessage: 'message.create',
    addReaction: 'reaction.add'
});
const SENDER_COMMAND_LIMIT = 80;
const COMMAND_SURFACE = 'client-v2-kernel-command';

const SESSION_COMMAND_DEPENDENCIES = Object.freeze([
    'client-v2-session-socket-owner',
    'runtime manager owners RoomDirectoryManager and RenderedRoomOwner',
    'ElectronBridge.auth',
    'server profile store adapter',
    'profile-scoped Electron auth storage'
]);
const CONVERSATION_COMMAND_DEPENDENCIES = Object.freeze([
    'Runtime state sync',
    'client-v2-session-socket-owner socket readiness',
    'SocketGateway.request',
    'SocketGateway.sendBinary for file uploads',
    'SocketIngressDispatcher callback resolution'
]);
const CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES = Object.freeze([
    'Runtime state sync',
    'client-v2-session-socket-owner socket readiness',
    'SocketGateway.request',
    'SocketIngressDispatcher callback resolution',
    'authenticated REST adapter for room member routes'
]);
const LOCAL_PREFERENCE_COMMAND_DEPENDENCIES = Object.freeze([
    'ElectronBridge preferences',
    'reused store adapter',
    'client-v2 notification delivery service'
]);
const REALTIME_MEDIA_COMMAND_DEPENDENCIES = Object.freeze([
    'injected room joinVoiceRoom command',
    'injected room leaveVoiceRoom command',
    'mediaEngines.CallManager renderer/sound engine',
    'mediaEngines.CaptureProviderLifecycleOwner capture engine',
    'mediaEngines.ScreenWatchManager watch engine',
    'mediaEngines.MultiRoomManager watch telemetry engine',
    'ScreenShareModal when startViaModal is true',
    'Electron capture APIs through CaptureProviderLifecycleOwner'
]);
const SOUNDBOARD_COMMAND_DEPENDENCIES = Object.freeze([
    'SocketGateway.request for soundboard WebSocket commands',
    'authenticated fetch for soundboard upload/download routes',
    'existing soundboard DOM panel anchors',
    'Web Audio API for local soundboard playback'
]);

const COMMAND_TRACE_METADATA = Object.freeze({
    bootstrap: {
        pathClassification: 'client-v2-canonical-electron-bootstrap-snapshot-with-runtime-readiness',
        commandDependencies: [
            'runtime readiness synchronization',
            'ElectronBridge canonical bootstrap snapshot',
            'reused store adapters for live runtime synchronization'
        ]
    },
    selectServerProfile: {
        pathClassification: 'client-v2-owned-session-command-over-injected-server-profile-engine',
        commandDependencies: [
            'runtime synchronization state',
            'server profile store adapter',
            'client-v2-session-socket-owner profile switch',
            'client-v2-session-socket-owner connection control'
        ]
    },
    restorePersistedSession: {
        pathClassification: 'client-v2-owned-session-command-over-injected-auth-engine',
        commandDependencies: SESSION_COMMAND_DEPENDENCIES
    },
    connect: {
        pathClassification: 'client-v2-owned-session-command-over-injected-engines',
        commandDependencies: SESSION_COMMAND_DEPENDENCIES
    },
    disconnect: {
        pathClassification: 'client-v2-owned-session-command-over-injected-engines',
        commandDependencies: SESSION_COMMAND_DEPENDENCIES
    },
    login: {
        pathClassification: 'client-v2-owned-session-command-over-injected-auth-engine',
        commandDependencies: SESSION_COMMAND_DEPENDENCIES
    },
    logout: {
        pathClassification: 'client-v2-owned-session-command-over-injected-auth-engine',
        commandDependencies: SESSION_COMMAND_DEPENDENCIES
    },
    refreshDirectory: {
        pathClassification: 'client-v2-owned-session-directory-command-over-injected-room-engine',
        commandDependencies: [
            'client-v2-session-socket-owner socket readiness',
            'runtime manager owner RoomDirectoryManager',
            'runtime wait/sync commands'
        ]
    },
    openConversation: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    ensureTextRoomMlsReady: {
        pathClassification: 'client-v2-owned-text-room-mls-readiness-command',
        commandDependencies: [
            'runtime manager owner MLSGroupManager',
            'DeviceIdentityManager ready trusted local device identity',
            'SocketGateway.request for room MLS state and commit commands'
        ]
    },
    loadConversationHistory: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    setConversationTyping: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    sendMessage: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    retryPendingMessage: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    discardPendingMessage: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    listUnverifiedUserRoots: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    acceptUnverifiedUserRoot: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    editMessage: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    deleteMessage: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    deleteMessageForMe: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    getChatPermissions: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    addReaction: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    removeReaction: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    markConversationRead: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    refreshConversationUnreadCounts: {
        pathClassification: 'client-v2-owned-conversation-shell-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    createPoll: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    votePoll: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    getPollResults: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    searchUsers: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    getOnlineUsers: {
        pathClassification: 'client-v2-owned-users-presence-transport-and-visible-user-list-refresh',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    uploadFileAttachment: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    listMessageAttachments: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    deleteFileAttachment: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    requestLinkPreview: {
        pathClassification: 'client-v2-owned-conversation-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    getForumSnapshot: {
        pathClassification: 'client-v2-owned-forum-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    createForumBoard: {
        pathClassification: 'client-v2-owned-forum-management-transport-and-controls',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    updateForumBoard: {
        pathClassification: 'client-v2-owned-forum-management-transport-and-controls',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    deleteForumBoard: {
        pathClassification: 'client-v2-owned-forum-management-transport-and-controls',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    createForumThread: {
        pathClassification: 'client-v2-owned-forum-thread-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    updateForumThread: {
        pathClassification: 'client-v2-owned-forum-thread-management-transport-and-controls',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    deleteForumThread: {
        pathClassification: 'client-v2-owned-forum-thread-management-transport-and-controls',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    deleteForumMessage: {
        pathClassification: 'client-v2-owned-forum-reply-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    getForumThreadSnapshot: {
        pathClassification: 'client-v2-owned-forum-thread-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    loadForumThreadHistory: {
        pathClassification: 'client-v2-owned-forum-thread-history-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    createForumReply: {
        pathClassification: 'client-v2-owned-forum-reply-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    createForumPollReply: {
        pathClassification: 'client-v2-owned-forum-poll-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    markForumThreadRead: {
        pathClassification: 'client-v2-owned-forum-read-state-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    getForumUnreadCounts: {
        pathClassification: 'client-v2-owned-forum-unread-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    addForumReaction: {
        pathClassification: 'client-v2-owned-forum-reaction-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    removeForumReaction: {
        pathClassification: 'client-v2-owned-forum-reaction-transport-and-rendering',
        commandDependencies: CONVERSATION_COMMAND_DEPENDENCIES
    },
    createForumRoom: {
        pathClassification: 'client-v2-owned-forum-room-creation-over-admin-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    reservePrivateConversation: {
        pathClassification: 'client-v2-owned-private-conversation-reserve-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    createReservedRoomAdmissionAuthorizationChallenges: {
        pathClassification: 'client-v2-owned-private-conversation-admission-authorization-challenge-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    storeReservedRoomAdmissionAuthorizations: {
        pathClassification: 'client-v2-owned-private-conversation-admission-authorization-store-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    createPrivateRoomAdmissionAuthorizationChallenges: {
        pathClassification: 'client-v2-owned-private-room-admission-authorization-challenge-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    addPrivateRoomMember: {
        pathClassification: 'client-v2-owned-private-room-admission-authorize-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    invitePrivateRoomMembers: {
        pathClassification: 'client-v2-owned-private-room-member-invite-over-owner-signed-admission',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    removePrivateRoomMember: {
        pathClassification: 'client-v2-owned-private-room-member-remove-over-mls-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    leavePrivateRoom: {
        pathClassification: 'client-v2-owned-private-room-self-leave-over-mls-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },


    preparePrivateRoomPurge: {
        pathClassification: 'client-v2-owned-private-room-zero-crypto-purge-prepare-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    confirmPrivateRoomPurge: {
        pathClassification: 'client-v2-owned-private-room-zero-crypto-confirmed-purge-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    createPrivateConversation: {
        pathClassification: 'client-v2-owned-private-conversation-creation-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    searchPrivateRoomAddCandidates: {
        pathClassification: 'client-v2-owned-private-conversation-membership-candidate-search',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    endPendingPrivateRoomInvite: { pathClassification: 'client-v2-owned-invitation-end', commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES },
    listPrivateRoomPendingInvites: { pathClassification: 'client-v2-owned-invitation-management', commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES },
    listPendingPrivateRoomInvites: {
        pathClassification: 'client-v2-owned-private-conversation-pending-invite-inbox',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    joinPendingPrivateRoomInvite: {
        pathClassification: 'client-v2-owned-private-conversation-pending-invite-mls-join',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },

    renamePrivateRoom: {
        pathClassification: 'client-v2-owned-private-conversation-owner-rename',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    transferPrivateRoomOwnership: {
        pathClassification: 'client-v2-owned-private-conversation-owner-transfer-over-room-command',
        commandDependencies: CHANNEL_MANAGEMENT_COMMAND_DEPENDENCIES
    },
    joinVoiceRoom: {
        pathClassification: 'client-v2-owned-voice-command-over-injected-media-engines',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    leaveVoiceRoom: {
        pathClassification: 'client-v2-owned-voice-command-over-injected-media-engines',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    startConversationCall: {
        pathClassification: 'client-v2-owned-conversation-call-command-over-injected-renderer-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    acceptConversationCall: {
        pathClassification: 'client-v2-owned-conversation-call-command-over-injected-renderer-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    declineConversationCall: {
        pathClassification: 'client-v2-owned-conversation-call-command-over-injected-renderer-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    joinConversationCall: {
        pathClassification: 'client-v2-owned-conversation-call-command-over-injected-renderer-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    leaveConversationCall: {
        pathClassification: 'client-v2-owned-conversation-call-command-over-injected-renderer-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    getActiveConversationCalls: {
        pathClassification: 'client-v2-owned-conversation-call-command-over-injected-renderer-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    startScreenShare: {
        pathClassification: 'client-v2-owned-local-screen-share-command-over-injected-capture-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    stopScreenShare: {
        pathClassification: 'client-v2-owned-local-screen-share-command-over-injected-capture-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    watchScreenShare: {
        pathClassification: 'client-v2-owned-remote-screen-watch-command-over-injected-watch-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    unwatchScreenShare: {
        pathClassification: 'client-v2-owned-remote-screen-watch-command-over-injected-watch-engine',
        commandDependencies: REALTIME_MEDIA_COMMAND_DEPENDENCIES
    },
    setAudioInput: {
        pathClassification: 'client-v2-local-preference-facade',
        commandDependencies: LOCAL_PREFERENCE_COMMAND_DEPENDENCIES
    },
    setAudioOutput: {
        pathClassification: 'client-v2-local-preference-facade',
        commandDependencies: LOCAL_PREFERENCE_COMMAND_DEPENDENCIES
    },
    setUserVolume: {
        pathClassification: 'client-v2-reused-store-facade',
        commandDependencies: [
            'user volume store adapter'
        ]
    },
    setNotificationPref: {
        pathClassification: 'client-v2-reused-store-facade',
        commandDependencies: [
            'client-v2 notification preference adapter'
        ]
    },
    refreshSoundboard: {
        pathClassification: 'client-v2-owned-soundboard-service-and-panel',
        commandDependencies: SOUNDBOARD_COMMAND_DEPENDENCIES
    },
    triggerSoundboardSound: {
        pathClassification: 'client-v2-owned-soundboard-service-and-panel',
        commandDependencies: SOUNDBOARD_COMMAND_DEPENDENCIES
    },
    uploadSoundboardSound: {
        pathClassification: 'client-v2-owned-soundboard-service-and-panel',
        commandDependencies: SOUNDBOARD_COMMAND_DEPENDENCIES
    },
    deleteSoundboardSound: {
        pathClassification: 'client-v2-owned-soundboard-service-and-panel',
        commandDependencies: SOUNDBOARD_COMMAND_DEPENDENCIES
    },
    updateSoundboardSettings: {
        pathClassification: 'client-v2-owned-soundboard-service-and-panel',
        commandDependencies: SOUNDBOARD_COMMAND_DEPENDENCIES
    },
    setSoundboardPanelVisible: {
        pathClassification: 'client-v2-owned-soundboard-service-and-panel',
        commandDependencies: SOUNDBOARD_COMMAND_DEPENDENCIES
    }
});

export {
    COMMAND_TRACE_LIMIT,
    SENDER_COMMAND_TRACE_KEY,
    SENDER_COMMAND_OPERATION_TYPES,
    SENDER_COMMAND_LIMIT,
    COMMAND_SURFACE,
    COMMAND_TRACE_METADATA
};

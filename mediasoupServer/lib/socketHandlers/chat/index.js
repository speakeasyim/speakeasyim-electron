/**
 * Chat handlers registration module
 * Exports a function to register all chat-related WebSocket message handlers
 */

// Extended chat handlers
import SearchUsersHandler from './SearchUsersHandler.js';
import SearchPrivateRoomAddCandidatesHandler from './SearchPrivateRoomAddCandidatesHandler.js';
import ListRoomMembersHandler from './ListRoomMembersHandler.js';
import GrantRoomPolicyMemberHandler from './GrantRoomPolicyMemberHandler.js';
import RemoveRoomPolicyMemberHandler from './RemoveRoomPolicyMemberHandler.js';
import GetOnlineUsersHandler from './GetOnlineUsersHandler.js';
import DeleteMessageForMeHandler from './DeleteMessageForMeHandler.js';
import GetChatPermissionsHandler from './GetChatPermissionsHandler.js';
import AssertConversationAccessHandler from './AssertConversationAccessHandler.js';

const CHAT_HANDLER_REGISTRY = [
    {
        event: 'searchUsers',
        category: 'direct',
        createHandler: () => new SearchUsersHandler()
    },
    {
        event: 'searchPrivateRoomAddCandidates',
        category: 'direct',
        createHandler: () => new SearchPrivateRoomAddCandidatesHandler()
    },
    {
        event: 'listRoomMembers',
        category: 'direct',
        createHandler: () => new ListRoomMembersHandler()
    },
    {
        event: 'grantRoomPolicyMember',
        category: 'direct',
        createHandler: () => new GrantRoomPolicyMemberHandler()
    },
    {
        event: 'removeRoomPolicyMember',
        category: 'direct',
        createHandler: () => new RemoveRoomPolicyMemberHandler()
    },
    {
        event: 'getOnlineUsers',
        category: 'direct',
        createHandler: () => new GetOnlineUsersHandler()
    },
    {
        event: 'deleteMessageForMe',
        category: 'messages',
        createHandler: () => new DeleteMessageForMeHandler()
    },
    {
        event: 'getChatPermissions',
        category: 'queries',
        createHandler: () => new GetChatPermissionsHandler()
    },
    {
        event: 'assertConversationAccess',
        category: 'queries',
        createHandler: () => new AssertConversationAccessHandler()
    }
];

/**
 * Register all chat handlers with the WebSocket message router
 * 
 * @param {Object} router - The message router instance to register handlers with
 */
export function registerChatHandlers(router) {
    const registeredHandlers = [];

    for (const { event, createHandler } of CHAT_HANDLER_REGISTRY) {
        const handler = createHandler();
        router.registerHandler(event, handler);
        registeredHandlers.push({
            event,
            handler: handler.handlerName
        });
    }

    return registeredHandlers;
}

/**
 * Get metadata about all registered chat handlers
 * Useful for debugging and documentation
 * 
 * @returns {Object} Handler metadata grouped by category
 */
export function getChatHandlersMetadata() {
    const metadata = {
        messages: {},
        channels: {},
        reactions: {},
        typing: {},
        queries: {},
        direct: {},
        polls: {},
        status: {}
    };

    for (const { event, category, createHandler } of CHAT_HANDLER_REGISTRY) {
        metadata[category][event] = createHandler().getMetadata();
    }

    return metadata;
}

/**
 * List of all chat handler message types
 * Used for validation and router setup
 */
export const CHAT_MESSAGE_TYPES = [
    ...CHAT_HANDLER_REGISTRY.map(({ event }) => event)
];

export default {
    registerChatHandlers,
    getChatHandlersMetadata,
    CHAT_MESSAGE_TYPES
};

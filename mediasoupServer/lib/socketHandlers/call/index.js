import {
    StartConversationCallHandler,
    RespondConversationCallHandler,
    JoinConversationCallHandler,
    LeaveConversationCallHandler,
    SettleConversationCallJoinHandler,
    GetActiveConversationCallsHandler,
    sweepStaleConversationCalls
} from './ConversationCallHandlers.js';

export { sweepStaleConversationCalls };

// Conversation-call handlers live in ConversationCallHandlers.js on the unified private-room model.
const CALL_HANDLER_REGISTRY = Object.freeze([
    { createHandler: () => new StartConversationCallHandler() },
    { createHandler: () => new RespondConversationCallHandler() },
    { createHandler: () => new JoinConversationCallHandler() },
    { createHandler: () => new LeaveConversationCallHandler() },
    { createHandler: () => new SettleConversationCallJoinHandler() },
    { createHandler: () => new GetActiveConversationCallsHandler() }
]);

export function registerCallHandlers(router) {
    const registeredHandlers = [];
    for (const { createHandler } of CALL_HANDLER_REGISTRY) {
        const handler = createHandler();
        const metadata = handler.getMetadata();
        router.registerHandler(metadata.event, handler);
        registeredHandlers.push({
            event: metadata.event,
            handler: handler.constructor.name,
            category: metadata.category
        });
    }

    return registeredHandlers;
}

export const CALL_MESSAGE_TYPES = [
    ...CALL_HANDLER_REGISTRY.map(({ createHandler }) => createHandler().getMetadata().event)
];

export default { registerCallHandlers, CALL_MESSAGE_TYPES, sweepStaleConversationCalls };

import AdminDeleteRoomHandler from './adminDeleteRoomHandler.js';
import AdminRenameRoomHandler from './adminRenameRoomHandler.js';

const ADMIN_HANDLER_REGISTRY = Object.freeze([
    {
        createHandler: () => new AdminDeleteRoomHandler()
    },
    {
        createHandler: () => new AdminRenameRoomHandler()
    }
]);

export function registerAdminHandlers(router) {
    const registeredHandlers = [];
    
    for (const { createHandler } of ADMIN_HANDLER_REGISTRY) {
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

export const ADMIN_MESSAGE_TYPES = [
    ...ADMIN_HANDLER_REGISTRY.map(({ createHandler }) => createHandler().getMetadata().event)
];

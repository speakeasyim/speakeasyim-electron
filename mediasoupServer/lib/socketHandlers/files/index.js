/**
 * File handlers registration module
 * Exports a function to register all file-related WebSocket message handlers
 */


/**
 * Register all file handlers with the WebSocket message router
 *
 * @param {Object} router - The message router instance to register handlers with
 */
export function registerFileHandlers(router) {
    return FILE_MESSAGE_TYPES.map((event) => ({ event }));
}

/**
 * Get metadata about all registered file handlers
 * Useful for debugging and documentation
 *
 * @returns {Object} Handler metadata grouped by category
 */
export function getFileHandlersMetadata() {
    return {
        upload: {},
        retrieval: {},
        management: {}
    };
}

/**
 * List of all file handler message types
 * Used for validation and router setup
 */
export const FILE_MESSAGE_TYPES = [
];

export default {
    registerFileHandlers,
    getFileHandlersMetadata,
    FILE_MESSAGE_TYPES
};

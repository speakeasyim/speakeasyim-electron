 
/**
 * Feature flags for controlling which handler categories are enabled
 * All categories are enabled by default.
 * Environment variables can disable specific categories if needed.
 */
export const HANDLER_FEATURE_FLAGS = {
    room: process.env.DISABLE_ROOM_HANDLERS !== 'true',
    media: process.env.DISABLE_MEDIA_HANDLERS !== 'true',
    chat: process.env.DISABLE_CHAT_HANDLERS !== 'true',
    connection: process.env.DISABLE_CONNECTION_HANDLERS !== 'true',
    admin: process.env.DISABLE_ADMIN_HANDLERS !== 'true',
    recording: process.env.DISABLE_RECORDING_HANDLERS !== 'true',
    files: process.env.DISABLE_FILE_HANDLERS !== 'true',
    screenShare: process.env.DISABLE_SCREEN_SHARE_HANDLERS !== 'true',
    telemetry: process.env.DISABLE_TELEMETRY_HANDLERS !== 'true',
    monitoring: process.env.DISABLE_MONITORING_HANDLERS !== 'true',
    soundboard: process.env.DISABLE_SOUNDBOARD_HANDLERS !== 'true',
    forum: process.env.DISABLE_FORUM_HANDLERS !== 'true',
    e2ee: true
};

 export const USE_NEW_HANDLERS = process.env.DISABLE_ALL_HANDLERS !== 'true';

/**
 * Check if the handler system is enabled and should be used
 * 
 * @returns {boolean} True if handlers should be used
 */
export function isNewHandlerSystemEnabled() {
    return USE_NEW_HANDLERS;
}

/**
 * Get current feature flags configuration
 * 
 * @returns {Object} Current feature flags
 */
export function getFeatureFlags() {
    return { ...HANDLER_FEATURE_FLAGS };
}

export default {
    HANDLER_FEATURE_FLAGS,
    USE_NEW_HANDLERS,
    isNewHandlerSystemEnabled,
    getFeatureFlags
};

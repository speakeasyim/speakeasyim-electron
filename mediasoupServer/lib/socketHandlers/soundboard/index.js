/**
 * Soundboard handlers registration module
 * Exports a function to register all soundboard-related WebSocket message handlers
 */

import SoundboardListHandler from './SoundboardListHandler.js';
import SoundboardDeleteHandler from './SoundboardDeleteHandler.js';
import SoundboardTriggerHandler from './SoundboardTriggerHandler.js';
import { GetSoundboardSettingsHandler, UpdateSoundboardSettingsHandler } from './SoundboardSettingsHandler.js';

/**
 * Register all soundboard handlers with the WebSocket message router
 *
 * @param {Object} router - The message router instance to register handlers with
 * @returns {Array<Object>} Registered handler metadata
 */
export function registerSoundboardHandlers(router) {
    const handlers = [
        new SoundboardListHandler(),
        new SoundboardDeleteHandler(),
        new SoundboardTriggerHandler(),
        new GetSoundboardSettingsHandler(),
        new UpdateSoundboardSettingsHandler()
    ];

    const registeredHandlers = [];

    for (const handler of handlers) {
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

/**
 * List of all soundboard handler message types
 * Used for validation and router setup
 */
export const SOUNDBOARD_MESSAGE_TYPES = [
    'getSoundboardSounds',
    'deleteSoundboardSound',
    'triggerSoundboardSound',
    'getSoundboardSettings',
    'updateSoundboardSettings'
];

export default { registerSoundboardHandlers, SOUNDBOARD_MESSAGE_TYPES };

import BaseHandler from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { getSoundboardSounds, getSoundboardSettings } from '../../soundboardDb.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { DEFAULT_SOUNDBOARD_SETTINGS } from '../../soundboardPolicy.js';

export default class SoundboardListHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_SOUNDBOARD_CONTROL;
    }

    getMetadata() {
        return {
            event: 'getSoundboardSounds',
            category: 'soundboard',
            description: 'List all sounds for a room soundboard',
            requiresAuth: true
        };
    }

    async execute(socket, message, context) {
        const { roomId } = message.data || {};
        if (roomId) {
            const userId = context?.user?.id || null;
            if (!userId) {
                throw new Error('Authentication required');
            }
            await requireRoomAccess({ userId, roomId, action: 'view', surface: 'soundboard' });
        }

        const [sounds, settings] = await Promise.all([
            getSoundboardSounds(roomId || null),
            roomId ? getSoundboardSettings(roomId) : null
        ]);

        await this.sendSuccess(socket, {
            event: 'soundboardSounds',
            data: {
                sounds: sounds || [],
                settings: settings || DEFAULT_SOUNDBOARD_SETTINGS
            },
            id: message.id
        });
    }
}

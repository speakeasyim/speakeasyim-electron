import Logger from '../../Logger.js';
import BaseHandler from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { getSoundboardSettings, upsertSoundboardSettings } from '../../soundboardDb.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { canonicalSoundboardPeerUserId, recordSoundboardBroadcastSkip, sendSoundboardRoomBroadcast } from '../../soundboardBroadcast.js';
import { DEFAULT_SOUNDBOARD_SETTINGS, SOUNDBOARD_AUDIO_MIME_TYPES } from '../../soundboardPolicy.js';
import { assertSoundboardMaxFileSizeBytes, assertSoundboardMaxDurationMs } from '../../../../shared/soundboardContract.mjs';

const logger = new Logger('SoundboardSettings');

export class GetSoundboardSettingsHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_SOUNDBOARD_CONTROL;
    }

    getMetadata() {
        return {
            event: 'getSoundboardSettings',
            category: 'soundboard',
            description: 'Get soundboard settings for a room',
            requiresAuth: true
        };
    }

    async execute(socket, message, context) {
        const { roomId } = message.data || {};
        if (!roomId) {
            // No room context — return defaults
            await this.sendSuccess(socket, {
                event: 'soundboardSettings',
                data: {
                    settings: DEFAULT_SOUNDBOARD_SETTINGS
                },
                id: message.id
            });
            return;
        }

        const userId = context?.user?.id || null;
        if (!userId) {
            throw new Error('Authentication required');
        }
        await requireRoomAccess({ userId, roomId, action: 'view', surface: 'soundboard' });
        const settings = await getSoundboardSettings(roomId);
        await this.sendSuccess(socket, {
            event: 'soundboardSettings',
            data: {
                settings: settings || { ...DEFAULT_SOUNDBOARD_SETTINGS, roomId }
            },
            id: message.id
        });
    }
}

const VALID_AUDIO_FORMATS = new Set(SOUNDBOARD_AUDIO_MIME_TYPES);

function invalidSoundboardSetting(message) {
    return Object.assign(new Error(message), { code: 'SOUNDBOARD_SETTING_INVALID' });
}

export function sanitizeSoundboardSettingsPatch(newSettings) {
    const sanitized = {};
    if (newSettings.enabled !== undefined) {
        sanitized.enabled = Boolean(newSettings.enabled);
    }
    if (newSettings.maxSounds !== undefined) {
        const v = Number(newSettings.maxSounds);
        if (!Number.isInteger(v) || v < 1 || v > 500) {
            throw invalidSoundboardSetting('maxSounds must be an integer between 1 and 500');
        }
        sanitized.maxSounds = v;
    }
    if (newSettings.maxFileSizeBytes !== undefined) {
        sanitized.maxFileSizeBytes = assertSoundboardMaxFileSizeBytes(newSettings.maxFileSizeBytes);
    }
    if (newSettings.maxDurationMs !== undefined) {
        sanitized.maxDurationMs = assertSoundboardMaxDurationMs(newSettings.maxDurationMs);
    }
    if (newSettings.cooldownMs !== undefined) {
        const v = Number(newSettings.cooldownMs);
        if (!Number.isInteger(v) || v < 0 || v > 30000) {
            throw invalidSoundboardSetting('cooldownMs must be an integer between 0 and 30000');
        }
        sanitized.cooldownMs = v;
    }
    if (newSettings.allowedFormats !== undefined) {
        const formats = String(newSettings.allowedFormats).split(',').map(f => f.trim()).filter(Boolean);
        for (const fmt of formats) {
            if (!VALID_AUDIO_FORMATS.has(fmt)) {
                throw invalidSoundboardSetting(`Invalid audio format: ${fmt}`);
            }
        }
        if (formats.length === 0) {
            throw invalidSoundboardSetting('allowedFormats must contain at least one valid format');
        }
        sanitized.allowedFormats = formats.join(',');
    }
    return sanitized;
}

export class UpdateSoundboardSettingsHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = ['room.update'];
        this.auditLog = true;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_SOUNDBOARD_CONTROL;
    }

    getMetadata() {
        return {
            event: 'updateSoundboardSettings',
            category: 'soundboard',
            description: 'Update soundboard settings for a room (admin only)',
            requiresAuth: true
        };
    }

    async execute(socket, message, context) {
        const { roomId, settings: newSettings } = message.data || {};
        if (!roomId || !newSettings) {
            throw new Error('Missing roomId or settings');
        }

        const userId = context?.user?.id || null;
        if (!userId) {
            throw new Error('Authentication required');
        }
        await requireRoomAccess({ userId, roomId, action: 'manage', surface: 'soundboard' });

        const sanitized = sanitizeSoundboardSettingsPatch(newSettings);

        const updated = await upsertSoundboardSettings(roomId, {
            ...sanitized,
            updatedBy: userId
        });

        await this.sendSuccess(socket, {
            event: 'soundboardSettingsUpdated',
            data: { settings: updated },
            id: message.id
        });

        try {
            const broadcastPayload = JSON.stringify({
                event: 'soundboardSettingsUpdated',
                data: { settings: updated }
            });
            const sentSockets = new Set([socket]);
            for (const [, peer] of peerConnections) {
                if (peer.roomId === roomId && peer.socket?.readyState === 1 && sentSockets.has(peer.socket)) {
                    recordSoundboardBroadcastSkip({
                        userId: canonicalSoundboardPeerUserId(peer),
                        roomId,
                        surface: 'soundboard_settings_broadcast',
                        skippedReason: 'duplicate_socket'
                    });
                    continue;
                }
                if (peer.roomId === roomId && peer.socket?.readyState === 1) {
                    const result = await sendSoundboardRoomBroadcast({
                        socket: peer.socket,
                        userId: canonicalSoundboardPeerUserId(peer),
                        roomId,
                        payload: broadcastPayload,
                        surface: 'soundboard_settings_broadcast'
                    });
                    if (result.sent) {
                        sentSockets.add(peer.socket);
                    }
                }
            }
        } catch (error) {
            logger.error('Soundboard settings publication failed after commit', { error: error?.message });
        }
    }
}

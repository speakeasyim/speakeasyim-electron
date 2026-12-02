import { SocketClientError } from '../../SocketClientError.js';
import Logger from '../../Logger.js';
import BaseHandler from '../base/BaseHandler.js';
import { assertExactSoundboardSoundDeletedDTO } from '../../../../shared/soundboardContract.mjs';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { getSoundboardSoundMetadata, deleteSoundboardSound } from '../../soundboardDb.js';
import { createPermissionChecker } from '../../rbac.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { canonicalSoundboardPeerUserId, recordSoundboardBroadcastSkip, sendSoundboardRoomBroadcast } from '../../soundboardBroadcast.js';

const logger = new Logger('SoundboardDeletion');

function soundNotFoundError() {
    return new SocketClientError('NOT_FOUND', 'Sound not found');
}

export default class SoundboardDeleteHandler extends BaseHandler {
    constructor() {
        super();
        // Empty: non-admins (owners) must also be allowed through; admin check is in execute()
        this.requiredPermissions = [];
        this.auditLog = true;
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_SOUNDBOARD_CONTROL;
    }

    getMetadata() {
        return {
            event: 'deleteSoundboardSound',
            category: 'soundboard',
            description: 'Delete a sound from the room soundboard',
            requiresAuth: true
        };
    }

    async execute(socket, message, context) {
        const { soundId } = message.data || {};
        if (!soundId) {
            throw new Error('Missing soundId');
        }

        const sound = await getSoundboardSoundMetadata(soundId);
        if (!sound) {
            throw soundNotFoundError();
        }

        const userId = context?.user?.id || null;
        if (!userId) {
            throw new Error('Authentication required');
        }
        if (sound.roomId) {
            await requireRoomAccess({ userId, roomId: sound.roomId, action: 'manage', surface: 'soundboard' });
        } else {
            const { can } = createPermissionChecker({ cacheMode: 'shared' });
            if (!(await can(userId, 'room.update'))) {
                throw new Error('Required permission missing: room.update for global soundboard deletion');
            }
        }

        await deleteSoundboardSound(soundId);

        assertExactSoundboardSoundDeletedDTO({ soundId, roomId: sound.roomId });
        await this.sendSuccess(socket, {
            event: 'soundboardSoundDeletedAck',
            data: { success: true, soundId },
            id: message.id
        });
        try {
            const deletePayloadStr = JSON.stringify({
                event: 'soundboardSoundDeleted',
                data: { soundId, roomId: sound.roomId }
            });
            const sentSockets = new Set();
            for (const [, peer] of peerConnections) {
                const peerUserId = canonicalSoundboardPeerUserId(peer);
                let broadcastRoomId = null;
                if (sound.roomId) {
                    if (peer.roomId !== sound.roomId) {
                        continue;
                    }
                    broadcastRoomId = sound.roomId;
                } else if (typeof peer.roomId === 'string' && peer.roomId) {
                    broadcastRoomId = peer.roomId;
                }
                if (peerUserId && broadcastRoomId && peer.socket?.readyState === 1 && sentSockets.has(peer.socket)) {
                    recordSoundboardBroadcastSkip({
                        userId: peerUserId,
                        roomId: broadcastRoomId,
                        surface: 'soundboard_delete_broadcast',
                        skippedReason: 'duplicate_socket'
                    });
                    continue;
                }
                if (!peerUserId || !broadcastRoomId || peer.socket?.readyState !== 1) {
                    continue;
                }
                const result = await sendSoundboardRoomBroadcast({
                    socket: peer.socket,
                    userId: peerUserId,
                    roomId: broadcastRoomId,
                    payload: deletePayloadStr,
                    surface: 'soundboard_delete_broadcast'
                });
                if (result.sent) {
                    sentSockets.add(peer.socket);
                }
            }
        } catch (error) {
            logger.error('Soundboard deletion publication failed after commit', { error: error?.message });
        }
    }
}

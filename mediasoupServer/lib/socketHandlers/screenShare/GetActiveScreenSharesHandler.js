import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import Logger from '../../Logger.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { getPeerUser } from '../../mediasoup/peerManager.js';
import { UNEXPECTED_SOCKET_ERROR_MESSAGE } from '../base/expectedErrors.js';
import { sendError } from '../../socketMessageUtils.js';
import { evaluateRoomAccess } from '../../conversationAccessService.js';

const logger = new Logger();

function requireScreenShareOwnerUser(user, peerId) {
    const userId = (user?.id ?? '');
    if (!userId) {
        throw new Error(`Screen share owner "${peerId}" is missing required user id`);
    }

    const displayName = String(user?.displayName ?? '').trim();
    if (!displayName) {
        throw new Error(`Screen share owner "${peerId}" is missing required displayName`);
    }

    return { userId, displayName };
}

/**
 * Handler for getting active screen shares across all rooms
 * Returns screen share producers that the user has permission to view
 */
export class GetActiveScreenSharesHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = []; // Room-specific permissions checked per room
        this.auditLog = false; // Read operation, no audit needed
        this.handlerName = 'GetActiveScreenSharesHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        // No additional validation needed - returns global screen shares
    }

    async execute(socket, message, context) {
        const user = context.user;
        
        try {
            const screenShares = [];
            
            // Check all rooms for active screen shares
            for (const room of allRooms.values()) {
                // Skip text-only rooms (they don't have MediaSoup capabilities)
                if (room._isTextOnly) continue;

                if (room._isCallRoom) {
                    const access = await evaluateRoomAccess({
                        userId: user.id,
                        roomId: room._conversationRoomId,
                        action: 'call',
                        surface: 'screen_share_list'
                    });
                    if (!access.allowed) {
                        continue;
                    }
                } else {
                    const access = await evaluateRoomAccess({
                        userId: user.id,
                        roomId: room._roomId,
                        action: 'view',
                        surface: 'screen_share_list'
                    });
                    if (!access.allowed) {
                        continue;
                    }
                }
                
                // Get screen share producers in this room (only voice rooms have this method)
                const screenProducers = room.screenShareWatch.getScreenShareProducers();
                
                for (const producer of screenProducers) {
                    // Only show video producers in the UI (clicking them will give both video and audio)
                    if (producer.kind !== 'video') continue;
                    
                    // Find the peer who owns this producer
                    let producerPeer = null;
                    for (const peer of room._peers.values()) {
                        if (peer.data.producers.has(producer.id)) {
                            producerPeer = peer;
                            break;
                        }
                    }
                    
                    if (!producerPeer) {
                        throw new Error(`Screen share producer "${producer.id}" is missing its owning peer`);
                    }

                    const producerUser = getPeerUser(producerPeer.id);
                    const ownerUser = requireScreenShareOwnerUser(producerUser, producerPeer.id);
                    screenShares.push({
                        producerId: producer.id,
                        roomId: room._roomId,
                        roomName: room._roomName,
                        roomType: room._roomType,
                        ownerUserId: ownerUser.userId,
                        ownerDisplayName: ownerUser.displayName,
                        producerKind: producer.kind,
                        startedAt: producer.appData?.startTime || new Date().toISOString(),
                        stats: {
                            score: producer.score || null,
                            layers: producer.appData?.videoLayerCapabilities?.spatialLayers ?? null
                        }
                    });
                }
            }
            
            await this.sendSuccess(socket, {
                event: 'activeScreenSharesList',
                data: {
                    screenShares,
                    totalCount: screenShares.length,
                    roomCount: new Set(screenShares.map(s => s.roomId)).size,
                    timestamp: new Date().toISOString()
                },
                id: message.id
            });
            
            return {
                screenShareCount: screenShares.length,
                roomsWithShares: new Set(screenShares.map(s => s.roomId)).size,
                totalRoomsChecked: Array.from(allRooms.values()).filter(r => !r._isTextOnly).length
            };
            
        } catch (error) {
            logger.error('Error getting active screen shares:', error);
            throw error;
        }
    }

    async handleError(socket, message, context, error) {
        logger.error(`GetActiveScreenSharesHandler error:`, {
            error: error.message,
            stack: error.stack,
            messageType: message?.event,
            userId: context.user?.id,
            socketId: socket?.id
        });
        
        await sendError(socket, {
            code: 'INTERNAL_ERROR',
            message: UNEXPECTED_SOCKET_ERROR_MESSAGE,
            id: message?.id
        });
    }
}

export default GetActiveScreenSharesHandler;

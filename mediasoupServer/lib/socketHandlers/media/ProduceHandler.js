import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { logAudit } from '../../auditLogger.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import {
    canSessionPublishScreenShare,
    isScreenShareProduceRequest
} from './screenSharePublishPolicy.js';
import {
    applyMobileVideoEncodingPolicy,
    shouldRejectMobileVideoProduce
} from './mobileProducePolicy.js';
import { applyScreenShareBitrateCapPolicy } from './screenShareBitrateCapPolicy.js';
import { resolveCurrentScreenSharePolicy } from './resolveScreenSharePolicy.js';
import { verifyMediaProducerBinding } from '../../mediaProducerBinding.js';
import {
    MEDIA_PRODUCER_BINDING_FIELDS
} from '../../../../shared/mediaE2eeContract.mjs';
import { PRODUCE_TARGET_RETIRED } from '../../mediasoup/modules/RoomMediaProducer.js';
import { accessRefusalReason } from './mediaOperationRefusal.js';

function requireString(value, fieldName) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${fieldName} is required`);
    }
    return value;
}


/**
 * Handler for produce WebSocket message
 * Handles WebRTC media production (audio/video streams)
 */
export class ProduceHandler extends BaseHandler {
    constructor({
        roomResolver = (roomId) => allRooms.get(roomId),
        accessChecker = requireRoomAccess,
        bindingVerifier = verifyMediaProducerBinding
    } = {}) {
        super();
        for (const [name, dependency] of Object.entries({ roomResolver, accessChecker, bindingVerifier })) {
            if (typeof dependency !== 'function') throw new TypeError(`ProduceHandler requires ${name}`);
        }
        this.roomResolver = roomResolver;
        this.accessChecker = accessChecker;
        this.bindingVerifier = bindingVerifier;
        this.handlerName = 'ProduceHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.auditLog = true;
        // Permission check is done per-room, not globally
        this.requiredPermissions = [];
    }

    /**
     * Custom permission validation for specific room
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} context - Handler execution context
     * @throws {Error} If permission check fails
     * @protected
     */
    async checkPermissions(socket, context) {
        // Permission check is done in execute method for specific room
        return true;
    }

    /**
     * Validate message data structure for produce request
     * 
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @throws {Error} If message validation fails
     * @protected
     */
    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        
        if (!message.data || typeof message.data !== 'object') {
            throw new Error('Missing message data');
        }
        
        if (!message.data.roomId || typeof message.data.roomId !== 'string') {
            throw new Error('Missing or invalid roomId');
        }

        if (!message.data.transportId || typeof message.data.transportId !== 'string') {
            throw new Error('Missing or invalid transportId');
        }

        if (message.data.kind !== 'audio' && message.data.kind !== 'video') {
            throw new Error('Missing or invalid kind');
        }

        if (!message.data.rtpParameters || typeof message.data.rtpParameters !== 'object') {
            throw new Error('Missing or invalid rtpParameters');
        }
    }

    /**
     * Execute the media production logic
     * 
     * @param {WebSocket} socket - WebSocket connection
     * @param {Object} message - Parsed WebSocket message
     * @param {Object} context - Handler execution context
     * @returns {Promise<Object>} Production result data
     */
    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;
        const peerId = socket.peerId;
        
        // Get the room
        const room = this.roomResolver(message.data.roomId);
        if (!room) {
            return this.sendRefusal(socket, message, 'target-unavailable');
        }

        if (room._isCallRoom) {
            try {
                await this.accessChecker({
                    userId: user.id,
                    roomId: room._conversationRoomId,
                    action: 'call',
                    surface: 'media_produce'
                });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') {
                    throw error;
                }
                return this.sendRefusal(socket, message, accessRefusalReason(error));
            }
        } else {
            try {
                await this.accessChecker({
                    userId: user.id,
                    roomId: room._roomId,
                    action: 'produce',
                    surface: 'media_produce'
                });
            } catch (error) {
                if (error?.code !== 'CONVERSATION_ACCESS_DENIED') {
                    throw error;
                }
                return this.sendRefusal(socket, message, accessRefusalReason(error));
            }
        }

        if (!peerId) {
            await this.sendError(socket, {
                code: 'BAD_REQUEST',
                message: 'Authenticated peer is required',
                id: messageId
            });
            return;
        }

        // Text rooms don't support media production
        if (room._isTextOnly) {
            return this.sendRefusal(socket, message, 'media-not-applicable');
        }

        // Check if this is a screen share
        const isScreenShare = isScreenShareProduceRequest(message.data.appData);

        if (isScreenShare) {
            console.log('[ScreenShare] Producer request received', {
                kind: message.data.kind,
                canPublishScreenShare: canSessionPublishScreenShare(socket)
            });
            // one canonical capability decision — the same
            // clientContext field the welcome payload echoes to the UI gate.
            if (!canSessionPublishScreenShare(socket)) {
                return this.sendRefusal(socket, message, 'unsupported-capability');
            }
        }

        if (shouldRejectMobileVideoProduce({
            kind: message.data.kind,
            mobilePolicy: socket.clientContext?.mobilePolicy
        })) {
            return this.sendRefusal(socket, message, 'unsupported-client');
        }

        let effectiveRtpParameters = message.data.rtpParameters;
        if (message.data.kind === 'video') {
            const constrainedResult = applyMobileVideoEncodingPolicy({
                rtpParameters: message.data.rtpParameters,
                mobilePolicy: socket.clientContext?.mobilePolicy
            });
            effectiveRtpParameters = constrainedResult.rtpParameters;

            if (constrainedResult.changed) {
                console.log('[MobileWebProfile] Applied constrained video encoding policy', {
                    constraints: constrainedResult.appliedConstraints
                });
            }
        }

        let screenSharePolicy = null;
        if (isScreenShare && message.data.kind === 'video') {
            const currentPolicy = await resolveCurrentScreenSharePolicy();
            const capResult = applyScreenShareBitrateCapPolicy({
                kind: message.data.kind,
                isScreenShare,
                rtpParameters: effectiveRtpParameters,
                enabled: currentPolicy.enabled,
                configuredCapBitrateBps: currentPolicy.configuredCapBitrateBps
            });
            effectiveRtpParameters = capResult.rtpParameters;
            screenSharePolicy = capResult.policy;

            if (capResult.changed) {
                console.warn('[ScreenShareBitrateCap] Applied admin screen share bitrate clamp', {
                    capBitrateBps: screenSharePolicy?.effectiveCapBitrateBps,
                    clampedEncodingCount: capResult.clampedEncodingCount
                });
            }
        }

         const ALLOWED_APPDATA_KEYS = new Set([
            'share',
            'userId',
            'displayName',
            'producerType',
            'videoLayerCapabilities',
            ...MEDIA_PRODUCER_BINDING_FIELDS
        ]);
        const rawAppData = message.data.appData || {};
        const sanitizedAppData = {};
        for (const [key, value] of Object.entries(rawAppData)) {
            if (ALLOWED_APPDATA_KEYS.has(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
                sanitizedAppData[key] = value;
            }
        }
        // share=true is valid for both video AND audio (screen shares produce both)
        if (sanitizedAppData.share !== undefined && sanitizedAppData.share !== true) {
            delete sanitizedAppData.share;
        }
        if (sanitizedAppData.producerType !== undefined && sanitizedAppData.producerType !== 'webcam') {
            throw new Error(`Unsupported producerType: ${sanitizedAppData.producerType}`);
        }
        const roomMediaSurfaceId = room._isCallRoom
            ? requireString(room._conversationRoomId, 'callRoom.conversationRoomId')
            : room._roomId;
        const mediaSurfaceType = isScreenShare ? 'screen_share' : 'room_media';
        const mediaSurfaceId = isScreenShare
            ? requireString(sanitizedAppData.mediaSurfaceId, 'appData.mediaSurfaceId')
            : roomMediaSurfaceId;
        const primaryCodec = effectiveRtpParameters?.codecs?.find((entry) => (
            typeof entry?.mimeType === 'string' && !entry.mimeType.toLowerCase().endsWith('/rtx')
        ));
        const codec = requireString(primaryCodec?.mimeType, 'rtpParameters primary codec').toLowerCase();
        const verifiedBinding = await this.bindingVerifier({
            socketDeviceId: socket.e2eeDeviceId,
            appData: sanitizedAppData,
            roomId: roomMediaSurfaceId,
            mediaSurfaceType,
            mediaSurfaceId,
            kind: message.data.kind,
            codec
        });
        Object.assign(sanitizedAppData, verifiedBinding);
        const isRoomWebcam = sanitizedAppData.mediaSurfaceType === 'room_media' && message.data.kind === 'video';
        if (isRoomWebcam && sanitizedAppData.producerType !== 'webcam') {
            throw new Error('Room video producer requires producerType webcam');
        }
        if (!isRoomWebcam && sanitizedAppData.producerType !== undefined) {
            throw new Error('producerType is only supported for room video');
        }

        // Call MediaSoup room produce method
        const data = await room.produce(
            peerId,
            message.data.transportId,
            message.data.kind,
            effectiveRtpParameters,
            sanitizedAppData
        );
        if (data === PRODUCE_TARGET_RETIRED) return this.sendRefusal(socket, message, 'target-unavailable');

        if (isScreenShare) {
            console.log('[ScreenShare] Producer created', {
                kind: message.data.kind,
                hasProducerId: Boolean(data?.id)
            });
        }

        // Send successful response
        const responseData = (screenSharePolicy && data && typeof data === 'object')
            ? { ...data, screenSharePolicy }
            : data;

        await this.sendSuccess(socket, { 
            event: 'produced', 
            message: 'Produced', 
            data: responseData, 
            id: messageId 
        });

        // Log audit with producer details
        await logAudit({ 
            actorId: user.id, 
            action: 'ws.produce_media', 
            targetType: 'producer', 
            targetId: data.id, 
            data: { 
                roomId: room._roomId, 
                kind: message.data.kind 
            } 
        });

        return { 
            producerId: data.id, 
            kind: message.data.kind,
            roomId: room._roomId 
        };
    }
}

export default ProduceHandler;

/*
Example usage test:
===================

const handler = new ProduceHandler();
const mockSocket = { 
    user: { id: 'user123', email: 'test@example.com' },
    send: (data) => console.log('Sent:', data)
};
const mockMessage = {
    event: 'produce',
    id: 'msg123',
    data: {
        roomId: 'room456',
        peerId: 'peer789',
        transportId: 'transport123',
        kind: 'audio', // or 'video'
        rtpParameters: {
            // MediaSoup RTP parameters
            codecs: [...],
            headerExtensions: [...],
            encodings: [...],
            rtcp: {...}
        },
        appData: { // optional
            userId: 'user123'
        }
    }
};
const mockContext = {
    user: mockSocket.user,
    permissions: { can: (userId, permission, roomId) => Promise.resolve(true) }
};

// This would call the handler
// await handler.handle(mockSocket, mockMessage, mockContext);
*/

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { sendMediaOperationRefusal, accessRefusalReason } from './mediaOperationRefusal.js';

export class GetTransportStatsHandler extends BaseHandler {
    constructor({ requireRoomAccess = requireMediaRoomAccess } = {}) {
        super();
        if (typeof requireRoomAccess !== 'function') throw new TypeError('GetTransportStatsHandler requires an access function');
        this._requireRoomAccess = requireRoomAccess;
        this.handlerName = 'GetTransportStatsHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        if (!message.data?.transportId) {
            throw new Error('transportId is required');
        }
    }

    async execute(socket, message, context) {
        const user = socket.user;
        const { transportId } = message.data;

        let target = null;
        let targetRoom = null;
        let targetRoomId = null;

        for (const [roomId, room] of allRooms.entries()) {
            if (!room || !room._peers) continue;
            for (const [peerId, peer] of room._peers.entries()) {
                const peerConn = peerConnections.get(peerId);
                if (peerConn?.user?.id === user.id && peer.data?.transports?.has(transportId)) {
                    target = room._transportManager.captureTransportTarget(peerId, transportId);
                    targetRoom = room;
                    targetRoomId = roomId;
                    break;
                }
            }
            if (target) break;
        }

        if (!target || target.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const current = () => allRooms.get(targetRoomId) === targetRoom && !targetRoom._closed
            && target.connection.user?.id === user.id && targetRoom._transportManager.isTransportTargetCurrent(target);
        const accessOptions = { userId: user.id, room: targetRoom, roomId: targetRoomId,
            action: 'view', surface: 'media_transport_stats' };
        try {
            await this._requireRoomAccess(accessOptions);
        } catch (error) {
            if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
            return sendMediaOperationRefusal(socket, message, accessRefusalReason(error));
        }
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const stats = await targetRoom._transportManager.collectTransportStats(target);
        if (stats?.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        try {
            await this._requireRoomAccess(accessOptions);
        } catch (error) {
            if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
            return sendMediaOperationRefusal(socket, message, accessRefusalReason(error));
        }
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');

        await this.sendSuccess(socket, {
            event: 'transportStats',
            data: stats,
            id: message.id
        });

        return { transportId };
    }
}

export default GetTransportStatsHandler;

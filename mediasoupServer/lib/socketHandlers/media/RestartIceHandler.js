import { SocketClientError } from '../../SocketClientError.js';
import { errors } from 'mediasoup';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { peerConnections } from '../../mediasoup/peerManager.js';
import { requireMediaRoomAccess } from './mediaRoomAccess.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { isSocketOutcomeDeliveryAllowed } from '../../socketMessageUtils.js';
import { accessRefusalReason } from './mediaOperationRefusal.js';

export class RestartIceHandler extends BaseHandler {
    constructor({ accessChecker = requireMediaRoomAccess } = {}) {
        super();
        if (typeof accessChecker !== 'function') throw new TypeError('RestartIceHandler requires an access function');
        this.accessChecker = accessChecker;
        this.handlerName = 'RestartIceHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.auditLog = false;
        this.requiredPermissions = [];
    }

    async checkPermissions(socket, context) {
        return true;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        const { transportId } = assertExactSocketData(message, 'restartIce', ['transportId']);
        if (typeof transportId !== 'string' || !transportId || transportId.trim() !== transportId || transportId.length > 256) {
            throw new SocketClientError('BAD_REQUEST', 'transportId must be a canonical identifier');
        }
    }

    async execute(socket, message, context) {
        const user = socket.user;
        const messageId = message.id;
        const { transportId } = message.data;

        let transport = null;
        let transportRoom = null;
        let transportPeer = null;
        let transportConnection = null;

        for (const room of allRooms.values()) {
            if (!room || !room._peers) continue;
            for (const [peerId, peer] of room._peers.entries()) {
                const peerConn = peerConnections.get(peerId);
                if (peerId === socket.peerId && peerConn?.socket === socket && !peer.retiring && peer.data.transports.has(transportId)) {
                    transport = peer.data.transports.get(transportId);
                    transportRoom = room;
                    transportPeer = peer;
                    transportConnection = peerConn;
                    break;
                }
            }
            if (transport) break;
        }

        if (!transport || transport.closed) return this.sendRefusal(socket, message, 'target-unavailable');
        try {
            await this.accessChecker({ userId: user.id, room: transportRoom, roomId: transportRoom._roomId, action: 'view', surface: 'media_transport' });
        } catch (error) {
            if (error?.code !== 'CONVERSATION_ACCESS_DENIED') throw error;
            return this.sendRefusal(socket, message, accessRefusalReason(error));
        }

        const isRetired = () => {
            if (!isSocketOutcomeDeliveryAllowed(socket) || allRooms.get(transportRoom._roomId) !== transportRoom || transportRoom._closed
                || transportRoom._peers.get(socket.peerId) !== transportPeer || transportPeer.retiring
                || peerConnections.get(socket.peerId) !== transportConnection || transportConnection.socket !== socket
                || transportPeer.data.transports.get(transportId) !== transport || transport.closed) return true;
            return false;
        };
        if (isRetired()) return this.sendRefusal(socket, message, 'target-unavailable');

        let iceParameters;
        try {
            iceParameters = await transport.restartIce();
        } catch (error) {
            if (isRetired() && (error instanceof errors.NotFoundError || error instanceof errors.WorkerClosedError)) {
                return this.sendRefusal(socket, message, 'target-unavailable');
            }
            throw error;
        }
        if (isRetired()) return this.sendRefusal(socket, message, 'target-unavailable');

        await this.sendSuccess(socket, {
            event: 'restartIce',
            data: iceParameters,
            id: messageId
        });

        return { transportId, iceParameters };
    }
}

export default RestartIceHandler;

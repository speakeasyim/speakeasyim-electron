import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';
import { canAccessConsumerMediaStats } from './mediaStatsAuthorization.js';
import { sendMediaOperationRefusal } from './mediaOperationRefusal.js';
import { inspectTemporalLayerRtpContract } from '../../../../shared/temporalLayerRtpContract.mjs';

const TRANSPORT_STAT_TYPE = 'webrtc-transport';

function readDumpLayers(dump, prefix) {
    const spatialLayer = Number(dump?.[`${prefix}SpatialLayer`]);
    const temporalLayer = Number(dump?.[`${prefix}TemporalLayer`]);
    return Number.isSafeInteger(spatialLayer) && Number.isSafeInteger(temporalLayer)
        ? { spatialLayer, temporalLayer }
        : null;
}

export class GetConsumerStatsHandler extends BaseHandler {
    constructor({ accessChecker = canAccessConsumerMediaStats } = {}) {
        super();
        if (typeof accessChecker !== 'function') throw new TypeError('GetConsumerStatsHandler requires accessChecker');
        this.accessChecker = accessChecker;
        this.handlerName = 'GetConsumerStatsHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL;
        this.requireAuth = true;
        this.requiredPermissions = [];
        this.auditLog = false;
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        if (!message.data?.consumerId) {
            throw new Error('consumerId is required');
        }
    }

    async execute(socket, message, context) {
        const { consumerId } = message.data;

        let consumerRoomId = null;
        let consumerRoom = null;
        let ownerPeerId = null;

        for (const [roomId, room] of allRooms.entries()) {
            if (!room || !room._peers) continue;
            for (const [peerId, peer] of room._peers.entries()) {
                if (peer.data?.consumers?.has(consumerId)) {
                    consumerRoomId = roomId;
                    consumerRoom = room;
                    ownerPeerId = peerId;
                    break;
                }
            }
            if (consumerRoom) break;
        }

        if (!consumerRoom) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const target = consumerRoom._mediaConsumer.captureConsumerStatsTarget(ownerPeerId, consumerId);
        if (target.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const current = () => allRooms.get(consumerRoomId) === consumerRoom && !consumerRoom._closed
            && consumerRoom._mediaConsumer.isConsumerStatsTargetCurrent(target);
        const checkAccess = async (...args) => {
            try { return await this.accessChecker(...args); }
            catch (error) {
                if (!['FORBIDDEN', 'CONVERSATION_ACCESS_DENIED'].includes(error?.code)) throw error;
                return false;
            }
        };
        const allowed = await checkAccess(socket, consumerRoom, consumerRoomId, ownerPeerId);
        if (!allowed) return sendMediaOperationRefusal(socket, message, 'access-denied');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const collected = await consumerRoom._mediaConsumer.collectConsumerStats(target);
        if (collected.outcome === 'refused') return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const stillAllowed = await checkAccess(socket, consumerRoom, consumerRoomId, ownerPeerId);
        if (!stillAllowed) return sendMediaOperationRefusal(socket, message, 'access-denied');
        if (!current()) return sendMediaOperationRefusal(socket, message, 'target-unavailable');
        const { stats, dump, transportStats, producerStats, producer } = collected;
        const transportStat = Array.isArray(transportStats)
            ? transportStats.find((stat) => stat?.type === TRANSPORT_STAT_TYPE) || null
            : null;
        const rtpStreamTemporalLayers = Number(dump?.rtpStream?.params?.temporalLayers);
        const layerAuthority = {
            preferredLayers: readDumpLayers(dump, 'preferred'),
            targetLayers: readDumpLayers(dump, 'target'),
            currentLayers: readDumpLayers(dump, 'current'),
            layerCapacity: {
                consumerEncodings: dump?.rtpParameters?.encodings || [],
                consumableEncodings: dump?.consumableRtpEncodings || [],
                rtpStreamTemporalLayers: Number.isSafeInteger(rtpStreamTemporalLayers)
                    ? rtpStreamTemporalLayers
                    : null
            },
            availableOutgoingBitrate: Number.isFinite(transportStat?.availableOutgoingBitrate)
                ? transportStat.availableOutgoingBitrate
                : null,
            transportSendBitrate: Number.isFinite(transportStat?.sendBitrate)
                ? transportStat.sendBitrate
                : null,
            transportRtpSendBitrate: Number.isFinite(transportStat?.rtpSendBitrate)
                ? transportStat.rtpSendBitrate
                : null,
            transportMinOutgoingBitrate: Number.isFinite(transportStat?.minOutgoingBitrate)
                ? transportStat.minOutgoingBitrate
                : null,
            transportMaxOutgoingBitrate: Number.isFinite(transportStat?.maxOutgoingBitrate)
                ? transportStat.maxOutgoingBitrate
                : null,
            probationBytesSent: Number.isFinite(transportStat?.probationBytesSent)
                ? transportStat.probationBytesSent
                : null,
            probationSendBitrate: Number.isFinite(transportStat?.probationSendBitrate)
                ? transportStat.probationSendBitrate
                : null,
            producerTemporalRtpContract: producer
                ? inspectTemporalLayerRtpContract(producer.rtpParameters)
                : null,
            producerBitrateByLayer: Array.isArray(producerStats)
                ? producerStats.map((stat) => ({
                    ssrc: Number.isSafeInteger(Number(stat?.ssrc)) ? Number(stat.ssrc) : null,
                    rid: typeof stat?.rid === 'string' ? stat.rid : null,
                    bitrate: Number.isFinite(Number(stat?.bitrate)) ? Number(stat.bitrate) : null,
                    bitrateByLayer: stat?.bitrateByLayer || null
                }))
                : []
        };

        await this.sendSuccess(socket, {
            event: 'consumerStats',
            data: { stats, layerAuthority },
            id: message.id
        });

        return { consumerId, ownerPeerId, roomId: consumerRoomId };
    }
}

export default GetConsumerStatsHandler;

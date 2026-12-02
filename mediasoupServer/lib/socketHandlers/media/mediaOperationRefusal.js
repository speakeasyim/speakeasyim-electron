import { FORBIDDEN_CODE } from '../../../../shared/requestRefusalContract.mjs';
import { SocketClientError } from '../../SocketClientError.js';
import { CONVERSATION_ACCESS_DENIED_CODE } from '../../../../shared/e2eeDeliveryContract.mjs';
import { sendSocketOutcome } from '../../socketMessageUtils.js';
import { CONSUMER_TARGET_GONE_ERROR_CODE, isNativeConsumerTargetGoneError } from '../../mediasoup/modules/RoomMediaConsumer.js';
import { MEDIA_REFUSAL_OPERATIONS, MEDIA_OPERATION_REFUSED_EVENT, ROOM_MEMBER_REMOVED_REFUSAL_REASON, createMediaOperationRefusal } from '../../../../shared/mediaOperationRefusalContract.mjs';

export function isMediaAccessDenial(error) {
    return error instanceof SocketClientError && (error.code === CONVERSATION_ACCESS_DENIED_CODE || error.code === FORBIDDEN_CODE);
}

export function accessRefusalReason(error) {
    return error?.code === CONVERSATION_ACCESS_DENIED_CODE && error.reason === ROOM_MEMBER_REMOVED_REFUSAL_REASON
        ? ROOM_MEMBER_REMOVED_REFUSAL_REASON : 'access-denied';
}

export function mediaRefusalReason(message, error) {
    const definition = MEDIA_REFUSAL_OPERATIONS[message?.event];
    if (!definition || error instanceof AggregateError) return null;
    if (['pauseProducer', 'resumeProducer', 'pauseConsumer', 'resumeConsumer', 'getProducerStats', 'getConsumerStats', 'getTransportStats'].includes(message.event)) return null;
    if (['setConsumerPreferredLayers', 'requestConsumerKeyFrame'].includes(message.event)
        && isNativeConsumerTargetGoneError(error)) return 'target-unavailable';
    if (isMediaAccessDenial(error)) return accessRefusalReason(error);
    const clientReasons = {
        NOT_FOUND: 'target-unavailable', NOT_APPLICABLE: 'media-not-applicable',
        WATCH_CONNECTION_RETIRED: 'connection-retired', WATCH_CANCELLED: 'superseded'
    };
    const reasons = {
        [CONSUMER_TARGET_GONE_ERROR_CODE]: 'target-unavailable', ROOM_TRANSPORT_CAPACITY_REACHED: 'capacity-reached',
        UNSUPPORTED_CAPABILITY: 'unsupported-capability', UNSUPPORTED_MOBILE_BROWSER: 'unsupported-client',
        MEDIA_PRODUCER_SLOT_OCCUPIED: 'publisher-active', E2EE_MEDIA_PRODUCER_BINDING_STALE: 'publication-authority-retired'
    };
    const reason = reasons[error?.code] ?? (error instanceof SocketClientError ? clientReasons[error.code] : null);
    return definition.reasons.includes(reason) ? reason : null;
}

export async function sendMediaOperationRefusal(socket, message, reason, retryAfterMs = null) {
    const result = createMediaOperationRefusal(message.event, message.data, reason, retryAfterMs);
    await sendSocketOutcome(socket, { event: MEDIA_OPERATION_REFUSED_EVENT, id: message.id, data: result });
    return result;
}

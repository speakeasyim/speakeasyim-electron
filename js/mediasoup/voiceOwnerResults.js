import { NativeCaptureSourceEvidenceError } from '../../shared/captureEncoderCadenceContract.mjs';
import { claimOwnerFailureReport } from '../client-v2/shared/createOwnerScope.js';
import { isBrandedExpectedPrecondition } from '../client-v2/shared/preconditionErrorCodes.js';
import { isConnectionCancellation, isOwnedServerResponseError, isSocketCallbackCancellation } from '../socketHandlers/socketMessages.js';
import { MEDIA_OPERATION_REFUSED_EVENT, MEDIA_REFUSAL_OPERATIONS, ROOM_MEMBER_REMOVED_REFUSAL_REASON, decodeMediaOperationRefusalEnvelope } from '../../shared/mediaOperationRefusalContract.mjs';
import { CONVERSATION_ACCESS_DENIED_CODE } from '../../shared/e2eeDeliveryContract.mjs';
import { createNonChatSocketContractRegistry } from '../client-v2/socket/createNonChatSocketContractRegistry.js';
import { mediaResult } from '../client-v2/shared/createOwnerMedia.js';
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

export { mediaResult };

const responseContracts = createNonChatSocketContractRegistry();
const sdkOutcomes = new WeakMap();
const roomMediaReporters = new WeakMap();

export function classifyRoomMediaPrecondition(error, context) {
    if (!context.mediaEncryptionManager.isRoomKeysEnded(error, context.roomId)) return null;
    if (isExpectedPreconditionError(error)) context.logger.client.debug('Room media keys ended', {
        stage: 'room-media-precondition', reason: 'room-keys-ended'
    });
    return mediaResult('target-gone', 'room-keys-ended');
}

export function createRoomMediaCommandReporter({ mediaEncryptionManager, roomId, logger, report }) {
    if (typeof mediaEncryptionManager?.isRoomKeysEnded !== 'function' || typeof roomId !== 'string' || !roomId
        || typeof logger?.client?.debug !== 'function' || typeof report !== 'function') throw new TypeError('Room media reporter requires room authority, logger and report');
    const reporter = failure => report(failure);
    roomMediaReporters.set(reporter, Object.freeze({ mediaEncryptionManager, roomId, logger }));
    return reporter;
}

export function admitTransportContinuation(scope, transport, stage, logger) {
    let retired;
    try { retired = scope.commit(stage, () => transport.closed); }
    catch (error) {
        if (!scope.isCancellation(error)) throw error;
        retired = true;
    }
    if (!retired) return null;
    logger?.client?.debug?.('Transport owner retired before continuation', { stage });
    return mediaResult('target-gone', 'transport-owner-retired');
}

export function describeOwnerFailure(failure) {
    return Object.freeze({
        owner: typeof failure.owner === 'string' ? failure.owner : 'voice',
        stage: typeof failure.stage === 'string' ? failure.stage : 'command',
        name: typeof failure.error?.name === 'string' ? failure.error.name : 'Error',
        code: typeof failure.error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(failure.error.code) ? failure.error.code : null,
        ...(failure.error instanceof NativeCaptureSourceEvidenceError ? { field: failure.error.field, receipt: failure.error.receipt } : {})
    });
}

export function reportOwnerFailure(logger, failure) {
    const claimed = claimOwnerFailureReport(failure);
    const original = claimOwnerFailureReport(failure.error);
    if (!claimed || !original) return;
    if (failure.error instanceof AggregateError && failure.error.errors.length) {
        for (const error of failure.error.errors) reportOwnerFailure(logger, { ...failure, error });
        return;
    }
    const level = isBrandedExpectedPrecondition(failure.error) ? 'debug' : 'error';
    logger.client[level]('[VoiceSession] Owner failure', describeOwnerFailure(failure), failure.error);
}

export async function runMediaCommand(scope, stage, body, report) {
    try { return await scope.run(stage, body); }
    catch (error) {
        if (scope.isCancellation(error)) return mediaResult('cancelled', 'owner-retired');
        const context = roomMediaReporters.get(report);
        const precondition = context ? classifyRoomMediaPrecondition(error, context) : null;
        if (precondition) return precondition;
        report(Object.freeze({ owner: 'media-command', stage, error }));
        return mediaResult('failed', 'command-failed', null, error);
    }
}

const CAPTURE_DEVICE_REFUSAL_NAMES = Object.freeze(new Set(['NotAllowedError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError']));
const CAPTURE_DEVICE_ABSENT_NAMES = Object.freeze(new Set(['NotFoundError', 'OverconstrainedError']));

export function captureDeviceRefusal(error, reason) {
    if (!(error instanceof globalThis.DOMException) || !CAPTURE_DEVICE_REFUSAL_NAMES.has(error.name)) return null;
    return mediaResult('refused', reason, Object.freeze({ errorName: error.name, absent: CAPTURE_DEVICE_ABSENT_NAMES.has(error.name) }));
}

export function normalizeVoiceResponse(scope, raw, socket, eventName, requestOwner, request) {
    return normalizeRemoteResponse(raw, socket, eventName, requestOwner, request).then(result => {
        if (result?.disposition === 'cancelled') return scope.commit('request-retired', () => result);
        return result;
    });
}

export function normalizeRemoteResponse(raw, socket, eventName, requestOwner, request) {
    return Promise.resolve(raw).then(response => {
        if (response?.event !== MEDIA_OPERATION_REFUSED_EVENT) return response;
        const refusal = decodeMediaOperationRefusalEnvelope(response, eventName, request);
        return mediaResult('refused', refusal.reason, refusal);
    }).catch(error => {
        if (isSocketCallbackCancellation(error, { socket, owner: requestOwner })) return mediaResult('cancelled', 'owner-retired');
        if (isConnectionCancellation(error, socket)) return mediaResult('cancelled', 'connection-lost');
        if (!Object.hasOwn(MEDIA_REFUSAL_OPERATIONS, eventName) && isOwnedServerResponseError(error, { socket, eventName, requestId: error.envelope?.id })) {
            if (['ROOM_JOIN_CAPACITY_REACHED'].includes(error.code)) return mediaResult('refused', 'capacity-reached');
            if (['RATE_LIMIT_EXCEEDED'].includes(error.code)) return mediaResult('refused', 'rate-limited');
            if (['NOT_FOUND', 'ROOM_CONSUMER_TARGET_GONE'].includes(error.code)) return mediaResult('target-gone', 'server-target-gone');
            if ([CONVERSATION_ACCESS_DENIED_CODE].includes(error.code) && error.details?.reason === ROOM_MEMBER_REMOVED_REFUSAL_REASON) {
                return mediaResult('refused', ROOM_MEMBER_REMOVED_REFUSAL_REASON);
            }
            if (['FORBIDDEN', 'ROOM_ACCESS_DENIED', 'ROOM_SEND_DENIED', 'ROOM_JOIN_DENIED', 'CONVERSATION_ACCESS_DENIED'].includes(error.code)) return mediaResult('refused', 'server-refused');
        }
        throw error;
    });
}

export function createMediaSdkOutcome(result, owner) {
    const error = new Error(`Media SDK operation ${result.disposition}`);
    sdkOutcomes.set(error, { result, owner });
    return error;
}

export function normalizeMediaSdkOutcome(raw, owner, transport) {
    return Promise.resolve(raw).catch(error => {
        const outcome = sdkOutcomes.get(error);
        if (outcome?.owner === owner) return outcome.result;
        if (transport.isOwnedOperationCancellation(error)) return mediaResult('target-gone', 'sdk-transport-retired');
        throw error;
    });
}

export function validateVoiceRetirementResponse(response, event, field, id, roomId) {
    if (response.event === MEDIA_OPERATION_REFUSED_EVENT) {
        const operation = event === 'webRtcTransportClosed' ? 'closeWebRtcTransport' : event === 'producerClosed' ? 'closeProducer' : 'closeConsumer';
        const refusal = decodeMediaOperationRefusalEnvelope(response, operation, { [field]: id });
        return mediaResult('refused', refusal.reason, refusal);
    }
    const validated = responseContracts.validateEnvelope({ ...response, direction: 'response' });
    if (event === 'webRtcTransportClosed') {
        const data = response.data;
        if (!data || Object.keys(data).length !== 2 || !Object.hasOwn(data, 'roomId') || !Object.hasOwn(data, 'transportId')
            || (data.roomId !== null && (typeof data.roomId !== 'string' || !data.roomId))) throw new TypeError('Transport retirement response has invalid fields');
    } else if (!validated.known) throw new TypeError('Unknown media retirement response');
    if (response.event !== event || !validated.accepted || response.data[field] !== id) throw new TypeError(`${event} retirement response identity changed`);
    if (response.data.roomId !== null && response.data.roomId !== roomId) throw new TypeError(`${event} retirement room changed`);
    return response.data.roomId === null ? mediaResult('already-retired', 'server-resource-absent') : mediaResult('applied', null, response);
}

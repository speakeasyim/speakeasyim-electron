import {
    COMMAND_TRACE_METADATA,
    SENDER_COMMAND_TRACE_KEY,
    SENDER_COMMAND_OPERATION_TYPES
} from './commandTraceMetadata.js';

function createNotImplementedCommand(commandName) {
    return async () => {
        throw new Error(`[ClientV2] Command unavailable: ${commandName}`);
    };
}

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createAppKernel requires ${dependencyName}`);
    }
}

function getCommandTraceMetadata(commandName) {
    const metadata = COMMAND_TRACE_METADATA[commandName];
    if (metadata) {
        return {
            pathClassification: metadata.pathClassification,
            commandDependencies: [...metadata.commandDependencies]
        };
    }

    return {
        pathClassification: 'client-v2-unimplemented-default-throw',
        commandDependencies: []
    };
}

function finiteDeliveryMs(startedAtMs, finishedAtMs) {
    const started = Number(startedAtMs);
    const finished = Number(finishedAtMs);
    if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) {
        return null;
    }
    return Math.round((finished - started) * 1000) / 1000;
}

function deliveryTimingValue(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.round(number * 1000) / 1000 : null;
}

function compactDeliveryServerTimingDiagnostics(timing) {
    if (!timing || typeof timing !== 'object' || Array.isArray(timing)) {
        return null;
    }
    return {
        transactionTotalMs: deliveryTimingValue(timing.transactionTotalMs),
        transactionBeginMs: deliveryTimingValue(timing.transactionBeginMs),
        transactionWorkMs: deliveryTimingValue(timing.transactionWorkMs),
        transactionCommitMs: deliveryTimingValue(timing.transactionCommitMs),
        roomAccessCheckMs: deliveryTimingValue(timing.roomAccessCheckMs),
        trustedSenderCheckMs: deliveryTimingValue(timing.trustedSenderCheckMs),
        roomConversationCheckMs: deliveryTimingValue(timing.roomConversationCheckMs),
        groupLockSelectMs: deliveryTimingValue(timing.groupLockSelectMs),
        activeSenderCheckMs: deliveryTimingValue(timing.activeSenderCheckMs),
        authenticatedDataDecodeMs: deliveryTimingValue(timing.authenticatedDataDecodeMs),
        storeEventMs: deliveryTimingValue(timing.storeEventMs),
        mailboxTargetSelectMs: deliveryTimingValue(timing.mailboxTargetSelectMs),
        mailboxBulkInsertMs: deliveryTimingValue(timing.mailboxBulkInsertMs),
        mailboxTargetDeviceCount: Number.isFinite(Number(timing.mailboxTargetDeviceCount))
            ? Number(timing.mailboxTargetDeviceCount)
            : null,
        mailboxDeliveryRowCount: Number.isFinite(Number(timing.mailboxDeliveryRowCount))
            ? Number(timing.mailboxDeliveryRowCount)
            : null
    };
}

function compactDeliverySenderCommandTrace(trace) {
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
        return null;
    }
    const operationType = String(trace.operationType || '').trim();
    if (!['message.create', 'reaction.add'].includes(operationType)) {
        return null;
    }
    const sendContextSource = trace.sendContextSource === 'cache'
        ? 'cache'
        : trace.sendContextSource === 'catch-up'
            ? 'catch-up'
            : null;
    return {
        schemaVersion: 1,
        commandName: String(trace.commandName || '').trim() || null,
        operationType,
        roomId: (trace.roomId) || null,
        encryptedEventId: trace.encryptedEventId ? String(trace.encryptedEventId) : null,
        targetEventId: trace.targetEventId ? String(trace.targetEventId) : null,
        sendContextSource,
        status: trace.status === 'FAIL' ? 'FAIL' : trace.status === 'PASS' ? 'PASS' : 'pending',
        durationsMs: {
            rendererCommandWrapper: finiteDeliveryMs(trace.rendererCommandWrapperStartedAtMs, trace.rendererCommandWrapperFinishedAtMs),
            rawCommand: finiteDeliveryMs(trace.rawCommandStartedAtMs, trace.rawCommandFinishedAtMs),
            conversationService: finiteDeliveryMs(trace.conversationServiceStartedAtMs, trace.conversationServiceFinishedAtMs),
            pendingRowAdd: finiteDeliveryMs(trace.pendingRowAddStartedAtMs, trace.pendingRowAddFinishedAtMs),
            transportSend: finiteDeliveryMs(trace.transportSendStartedAtMs, trace.transportSendFinishedAtMs),
            e2eeSendReadiness: finiteDeliveryMs(trace.e2eeSendReadinessStartedAtMs, trace.e2eeSendReadinessFinishedAtMs),
            identityReadiness: finiteDeliveryMs(trace.identityReadinessStartedAtMs, trace.identityReadinessFinishedAtMs),
            cryptoSend: finiteDeliveryMs(trace.cryptoSendStartedAtMs, trace.cryptoSendFinishedAtMs),
            mlsPrepare: finiteDeliveryMs(trace.mlsPrepareStartedAtMs, trace.mlsPrepareFinishedAtMs),
            sendContextCacheResolution: finiteDeliveryMs(
                trace.sendContextCacheResolutionStartedAtMs,
                trace.sendContextCacheResolutionFinishedAtMs
            ),
            sendContextCatchUpResolution: sendContextSource === 'catch-up'
                ? finiteDeliveryMs(
                    trace.sendContextCatchUpResolutionStartedAtMs,
                    trace.sendContextCatchUpResolutionFinishedAtMs
                )
                : null,
            mlsEncrypt: finiteDeliveryMs(trace.mlsEncryptStartedAtMs, trace.mlsEncryptFinishedAtMs),
            socketRequestRoundTrip: finiteDeliveryMs(trace.socketRequestStartedAtMs, trace.socketRequestFinishedAtMs),
            localCommittedRow: finiteDeliveryMs(trace.localCommittedRowStartedAtMs, trace.localCommittedRowFinishedAtMs),
            localDecryptedPersist: finiteDeliveryMs(trace.localPersistStartedAtMs, trace.localPersistFinishedAtMs),
            localConversationPublish: finiteDeliveryMs(trace.localPublishStartedAtMs, trace.localPublishFinishedAtMs),
            stateRevisionWait: finiteDeliveryMs(trace.stateRevisionWaitStartedAtMs, trace.stateRevisionWaitFinishedAtMs),
            commandReturn: finiteDeliveryMs(
                trace.stateRevisionWaitFinishedAtMs || trace.cryptoSendFinishedAtMs,
                trace.rendererCommandWrapperFinishedAtMs
            )
        },
        serverTimingDiagnostics: compactDeliveryServerTimingDiagnostics(trace.serverTimingDiagnostics),
        counters: {
            cryptoAttemptCount: Number.isFinite(Number(trace.cryptoAttemptCount))
                ? Number(trace.cryptoAttemptCount)
                : null
        },
        recordedAt: trace.recordedAt ? String(trace.recordedAt) : null
    };
}

function deliveryTraceFromPayload(payload) {
    const trace = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload[SENDER_COMMAND_TRACE_KEY]
        : null;
    return trace && typeof trace === 'object' && !Array.isArray(trace) ? trace : null;
}

function createDeliveryTraceForCommand(commandName, payload) {
    const operationType = SENDER_COMMAND_OPERATION_TYPES[commandName] || null;
    if (!operationType || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return null;
    }
    return {
        schemaVersion: 1,
        commandName,
        operationType,
        roomId: typeof payload.roomId === 'string' ? payload.roomId || null : null,
        targetEventId: commandName === 'addReaction' && payload.messageId
            ? String(payload.messageId)
            : null,
        traceOrigin: 'client-v2-command-wrapper',
        status: 'pending'
    };
}

function attachDeliveryTraceToPayload(payload, deliveryTrace) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !deliveryTrace) {
        return;
    }
    Object.defineProperty(payload, SENDER_COMMAND_TRACE_KEY, {
        value: deliveryTrace,
        enumerable: false,
        configurable: true
    });
}

function markDeliveryTrace(trace, fieldName) {
    if (!trace || typeof trace !== 'object') {
        return;
    }
    trace[fieldName] = Date.now();
}

export {
    createNotImplementedCommand,
    requireDependency,
    getCommandTraceMetadata,
    finiteDeliveryMs,
    compactDeliverySenderCommandTrace,
    deliveryTraceFromPayload,
    createDeliveryTraceForCommand,
    attachDeliveryTraceToPayload,
    markDeliveryTrace
};

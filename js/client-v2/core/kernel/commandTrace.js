import {
    COMMAND_TRACE_LIMIT,
    SENDER_COMMAND_LIMIT,
    COMMAND_SURFACE
} from './commandTraceMetadata.js';
import {
    getCommandTraceMetadata,
    deliveryTraceFromPayload,
    createDeliveryTraceForCommand,
    attachDeliveryTraceToPayload,
    markDeliveryTrace,
    compactDeliverySenderCommandTrace
} from './deliveryTrace.js';

export function createCommandTrace() {
    const entries = [];
    const deliverySenderCommandEntries = [];
    let nextSequence = 0;
    let totalCount = 0;

    function pushEntry(entry) {
        entries.push(entry);
        totalCount += 1;
        while (entries.length > COMMAND_TRACE_LIMIT) {
            entries.shift();
        }
        return entry;
    }

    function getSummary() {
        const lastEntry = entries[entries.length - 1] || null;
        const failureCount = entries.reduce((count, entry) => (
            entry.result?.status === 'rejected' ? count + 1 : count
        ), 0);

        return {
            totalCount,
            storedCount: entries.length,
            limit: COMMAND_TRACE_LIMIT,
            failureCount,
            lastCommand: lastEntry?.command || null,
            lastAction: lastEntry?.action || null,
            lastResultStatus: lastEntry?.result?.status || null,
            lastPathClassification: lastEntry?.pathClassification || null,
            lastCompletedAt: lastEntry?.completedAt || null
        };
    }

    function getEntries({ limit } = {}) {
        const normalizedLimit = Number(limit || entries.length);
        const boundedLimit = Number.isFinite(normalizedLimit) && normalizedLimit > 0
            ? Math.min(Math.floor(normalizedLimit), COMMAND_TRACE_LIMIT)
            : entries.length;
        return entries.slice(-boundedLimit).map((entry) => ({ ...entry }));
    }

    function getDeliverySenderCommandEntries({ limit } = {}) {
        const normalizedLimit = Number(limit || deliverySenderCommandEntries.length);
        const boundedLimit = Number.isFinite(normalizedLimit) && normalizedLimit > 0
            ? Math.min(Math.floor(normalizedLimit), SENDER_COMMAND_LIMIT)
            : deliverySenderCommandEntries.length;
        return deliverySenderCommandEntries
            .slice(-boundedLimit)
            .map((trace) => compactDeliverySenderCommandTrace(trace))
            .filter(Boolean);
    }

    function findDeliverySenderCommandTimeline(clientEventId) {
        for (let index = deliverySenderCommandEntries.length - 1; index >= 0; index -= 1) {
            const trace = deliverySenderCommandEntries[index];
            if (trace.clientEventId !== clientEventId) continue;
            return {
                ...Object.fromEntries(Object.entries(trace).filter(([key, value]) => key.endsWith('AtMs') && Number.isFinite(value))),
                serverTransactionMs: Number.isFinite(trace.serverTimingDiagnostics?.transactionTotalMs)
                    ? trace.serverTimingDiagnostics.transactionTotalMs : null
            };
        }
        return null;
    }

    function clear() {
        entries.length = 0;
        deliverySenderCommandEntries.length = 0;
        totalCount = 0;
    }

    function wrap(commandName, command) {
        return async (payload = {}) => {
            const sequence = ++nextSequence;
            const startedAtMs = Date.now();
            const metadata = getCommandTraceMetadata(commandName);
            let deliveryTrace = deliveryTraceFromPayload(payload);
            if (!deliveryTrace) {
                deliveryTrace = createDeliveryTraceForCommand(commandName, payload);
                attachDeliveryTraceToPayload(payload, deliveryTrace);
            }
            if (deliveryTrace) {
                deliveryTrace.rendererCommandWrapperStartedAtMs = startedAtMs;
                deliveryTrace.commandName = commandName;
                deliveryTrace.recordedAt = new Date().toISOString();
                deliverySenderCommandEntries.push(deliveryTrace);
                while (deliverySenderCommandEntries.length > SENDER_COMMAND_LIMIT) {
                    deliverySenderCommandEntries.shift();
                }
            }
            const baseEntry = {
                id: sequence,
                command: commandName,
                action: `client-v2 command:${commandName}`,
                surface: COMMAND_SURFACE,
                pathClassification: metadata.pathClassification,
                commandDependencies: metadata.commandDependencies,
                startedAt: new Date(startedAtMs).toISOString(),
                completedAt: null,
                durationMs: null,
                result: {
                    status: 'pending'
                }
            };
            const traceEntry = pushEntry(baseEntry);

            try {
                markDeliveryTrace(deliveryTrace, 'rawCommandStartedAtMs');
                const result = await command(payload);
                const completedAtMs = Date.now();
                deliveryTrace && (deliveryTrace.rawCommandFinishedAtMs = completedAtMs);
                deliveryTrace && (deliveryTrace.rendererCommandWrapperFinishedAtMs = completedAtMs);
                traceEntry.completedAt = new Date(completedAtMs).toISOString();
                traceEntry.durationMs = completedAtMs - startedAtMs;
                traceEntry.result = {
                    status: 'resolved'
                };
                if (deliveryTrace) {
                    deliveryTrace.status = 'PASS';
                }
                return result;
            } catch (error) {
                const completedAtMs = Date.now();
                deliveryTrace && (deliveryTrace.rawCommandFinishedAtMs = completedAtMs);
                deliveryTrace && (deliveryTrace.rendererCommandWrapperFinishedAtMs = completedAtMs);
                if (deliveryTrace) {
                    deliveryTrace.status = 'FAIL';
                }
                traceEntry.completedAt = new Date(completedAtMs).toISOString();
                traceEntry.durationMs = completedAtMs - startedAtMs;
                traceEntry.result = {
                    status: 'rejected'
                };
                throw error;
            }
        };
    }

    return Object.freeze({
        wrap,
        getEntries,
        getDeliverySenderCommandEntries,
        findDeliverySenderCommandTimeline,
        getSummary,
        clear
    });
}


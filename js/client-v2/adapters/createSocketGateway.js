import { markExpectedPrecondition } from '../shared/preconditionErrorCodes.js';
import { createNonChatSocketContractRegistry } from '../socket/createNonChatSocketContractRegistry.js';
import { claimOwnerFailureReport, createOwnerScope } from '../shared/createOwnerScope.js';
import { E2EE_DELIVERY_RATE_LIMIT_POLICY_ID, rateLimitRetryAfterMs } from '../../../shared/rateLimitContract.mjs';

function normalizeError(error) {
    if (!error) {
        return null;
    }

    if (error instanceof Error) {
        return {
            name: error.name,
            message: error.message,
            code: error.code || null,
            command: typeof error.command === 'string' ? error.command : null,
            stack: typeof error.stack === 'string' ? error.stack : null,
            cause: normalizeError(error.cause),
            errors: Array.isArray(error.errors) ? error.errors.map(normalizeError) : null
        };
    }

    return {
        name: 'Error',
        message: String(error)
    };
}

function e2eeDeliveryRetryAfterMs(error) {
    return rateLimitRetryAfterMs(error, E2EE_DELIVERY_RATE_LIMIT_POLICY_ID);
}

const RETIRED_CONNECTION_ERROR_CODES = Object.freeze(new Set([
    'SOCKET_SEND_UNAVAILABLE',
    'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE',
    'CLIENT_V2_SOCKET_CONNECTION_STALE'
]));

export function isRetiredConnectionError(error) {
    return RETIRED_CONNECTION_ERROR_CODES.has(error?.code);
}

export function createSocketGateway() {
    let state = {
        attached: false,
        connectionState: 'idle',
        connectionGeneration: 0,
        healthy: true,
        outstandingRequests: 0,
        lastError: null,
        inbound: {
            healthy: true,
            fatalError: null,
            fatalContext: null,
            fatalAt: null,
            fatalDiagnosticEvent: null,
            fatalDiagnosticEventCount: 0,
            ingressResetCount: 0,
            lastIngressReset: null,
            unknownEventIgnoredCount: 0,
            unknownFieldDroppedCount: 0,
            lastToleratedInbound: null,
            publishedCount: 0,
            acceptedCount: 0,
            rejectedCount: 0,
            unexpectedUnsolicitedCount: 0,
            unroutedRegisteredCount: 0,
            recoverableListenerErrorCount: 0,
            recoverableSubscriberErrorCount: 0,
            handlerFailureCount: 0,
            staleEnvelopeDiscardCount: 0,
            staleFatalSuppressionCount: 0,
            generationCancelledRequestCount: 0,
            listenerCount: 0,
            lastPublishedEvent: null,
            lastAcceptedEvent: null,
            lastRejectedEvent: null,
            lastRecoverableListenerError: null,
            lastRecoverableSubscriberError: null,
            lastHandlerFailure: null,
            unavailableBeforeReadyCount: 0,
            unavailableAfterReadyCount: 0,
            connectionOwnerPendingAcquisitionCount: 0,
            connectionOwnerLateSettlementCount: 0,
            lastConnectionOwnerRetirement: null
        }
    };
    let transport = null;
    let scheduler = null;
    const nonChatRegistry = createNonChatSocketContractRegistry();
    const listeners = new Set();
    const inboundListeners = new Set();
    const pendingRequests = new Set();
    let emitting = false;
    let connection = null;
    const connectionLeases = new WeakMap();
    let admittedConnectionLeaseCount = 0;
    const retiredConnectionOwners = new Set();
    const requestRejections = new WeakMap();
    const ingressCancellations = new WeakMap();
    const inboundHandlerFailures = new WeakSet();

    function registerConnectionLease(expectedConnectionGeneration, socket) {
        const { scope: lease, retire } = connection.scope.child('lease');
        connectionLeases.set(lease, { retire, transport, socket, generation: expectedConnectionGeneration });
        admittedConnectionLeaseCount += 1;
        return lease;
    }

    function requireConnectionLease(lease) {
        const retained = connectionLeases.get(lease);
        if (!retained) throw new TypeError('[ClientV2] Foreign connection lease');
        return retained;
    }

    function leaseRetirementReason(retained) {
        if (transport !== retained.transport) return 'connection-transport-changed';
        let socket;
        try {
            socket = transport.getConnectionSocket();
        } catch (error) {
            if (error?.code !== 'SOCKET_SEND_UNAVAILABLE') throw error;
            return 'connection-socket-unavailable';
        }
        return socket === retained.socket ? null : 'connection-socket-changed';
    }

    function assertConnectionLease(lease, operation) {
        const retained = requireConnectionLease(lease);
        const reason = lease.retired ? null : leaseRetirementReason(retained);
        if (reason) {
            observeConnectionRetirement(lease, retained.retire(reason), `connection:${retained.generation}/lease`, retained.generation, reason);
            for (const pending of pendingRequests) if (pending.connectionLease === lease) pending.stopLeasedWait();
        }
        try {
            return lease.commit(operation, () => lease);
        } catch (error) {
            if (lease.isCancellation(error)) ingressCancellations.set(error, { lease, generation: retained.generation });
            throw error;
        }
    }

    function isOwnedIngressCancellation(error, connectionGeneration) {
        const record = ingressCancellations.get(error);
        return !!record && record.generation === connectionGeneration && record.lease.isCancellation(error);
    }

    function recordConnectionOwnerFailure(failure, connectionGeneration, reason) {
        const claimed = claimOwnerFailureReport(failure);
        const original = claimOwnerFailureReport(failure.error);
        if (!claimed || !original) return;
        recordRecoverableSubscriberError(failure.error, {
            source: 'SocketGateway.connection', operation: failure.stage, owner: failure.owner, connectionGeneration, reason
        });
    }

    function recordConnectionOwnerEvidence(patch) {
        state = { ...state, inbound: { ...state.inbound, ...patch } };
    }

    function pendingOwnerAcquisitionCount() {
        const pending = new Set();
        for (const scope of retiredConnectionOwners) {
            const { pendingAcquisitions } = scope.snapshot();
            if (!pendingAcquisitions.length) retiredConnectionOwners.delete(scope);
            for (const acquisition of pendingAcquisitions) pending.add(acquisition);
        }
        return pending.size;
    }

    function observeConnectionRetirement(scope, retirement, owner, connectionGeneration, reason) {
        retiredConnectionOwners.add(scope);
        retirement.then((outcome) => {
            for (const failure of outcome.disposerFailures) recordConnectionOwnerFailure(failure, connectionGeneration, 'connection-owner-disposal-failed');
            for (const failure of outcome.bodyFailures) recordConnectionOwnerFailure(failure, connectionGeneration, 'connection-owner-body-failed');
            recordConnectionOwnerEvidence({
                lastConnectionOwnerRetirement: Object.freeze({
                    owner,
                    connectionGeneration,
                    reason,
                    disposition: outcome.disposition,
                    pendingAcquisitionCount: outcome.pendingAcquisitions.length,
                    disposerFailureCount: outcome.disposerFailures.length,
                    bodyFailureCount: outcome.bodyFailures.length
                })
            });
        });
    }

    function openConnection(connectionGeneration) {
        return Object.freeze({
            generation: connectionGeneration,
            ...createOwnerScope({
                name: `connection:${connectionGeneration}`,
                onLateDisposal(event) {
                    if (event.failure) recordConnectionOwnerFailure(event.failure, connectionGeneration, 'connection-owner-late-disposal-failed');
                    recordConnectionOwnerEvidence({ connectionOwnerLateSettlementCount: state.inbound.connectionOwnerLateSettlementCount + 1 });
                },
                describe: (stage) => ({
                    message: `[ClientV2] SocketGateway ${stage} rejected for stale connection generation ${connectionGeneration} (current ${connection.generation})`,
                    code: 'CLIENT_V2_SOCKET_CONNECTION_STALE',
                    connectionGeneration,
                    currentConnectionGeneration: connection.generation
                })
            })
        });
    }

    function cloneState() {
        return {
            ...state,
            inbound: {
                ...state.inbound,
                connectionOwnerPendingAcquisitionCount: pendingOwnerAcquisitionCount()
            }
        };
    }

    function createStaleConnectionError(connectionGeneration, operation, currentConnectionGeneration, cause) {
        const error = new Error(
            `[ClientV2] SocketGateway ${operation} rejected for stale connection generation ` +
            `${String(connectionGeneration)} (current ${String(currentConnectionGeneration)})`, { cause }
        );
        error.code = 'CLIENT_V2_SOCKET_CONNECTION_STALE';
        error.connectionGeneration = connectionGeneration;
        error.currentConnectionGeneration = currentConnectionGeneration;
        return error;
    }

    function isConnectionGenerationCurrent(connectionGeneration) {
        return Number.isSafeInteger(connectionGeneration) &&
            connectionGeneration > 0 &&
            connectionGeneration === state.connectionGeneration;
    }

    function assertConnectionGeneration(connectionGeneration, operation) {
        if (!isConnectionGenerationCurrent(connectionGeneration)) {
            throw createStaleConnectionError(connectionGeneration, operation, state.connectionGeneration);
        }
        return connectionGeneration;
    }

    function recordStaleEnvelopeDiscard() {
        state = {
            ...state,
            inbound: {
                ...state.inbound,
                staleEnvelopeDiscardCount: state.inbound.staleEnvelopeDiscardCount + 1
            }
        };
    }

    function suppressStaleFatal() {
        state = {
            ...state,
            inbound: {
                ...state.inbound,
                staleFatalSuppressionCount: state.inbound.staleFatalSuppressionCount + 1
            }
        };
    }

    function normalizeFatalContext(context = {}) {
        const normalized = context && typeof context === 'object' && !Array.isArray(context)
            ? context
            : { detail: String(context) };
        return Object.freeze({
            source: String(normalized.source || 'SocketGateway'),
            operation: normalized.operation ? String(normalized.operation) : null,
            eventName: normalized.eventName ? String(normalized.eventName) : null,
            direction: normalized.direction ? String(normalized.direction) : null,
            id: normalized.id ?? null,
            owner: normalized.owner ? String(normalized.owner) : null,
            connectionGeneration: normalized.connectionGeneration ?? null,
            reason: normalized.reason ? String(normalized.reason) : 'fatal-ingress-error'
        });
    }

    function createFatalRuntimeError(operation) {
        const fatal = state.inbound.fatalError;
        const message = fatal?.message || 'Client V2 socket ingress is fatal';
        const error = new Error(`[ClientV2] SocketGateway ${operation} rejected because ingress is fatal: ${message}`);
        error.code = 'CLIENT_V2_SOCKET_INGRESS_FATAL';
        error.cause = fatal;
        return error;
    }

    function ensureHealthy(operation) {
        if (state.healthy !== true || state.inbound.healthy !== true) {
            throw createFatalRuntimeError(operation);
        }
    }

    function applyFatalState(error, context = {}) {
        if (state.inbound.healthy === false) {
            return false;
        }

        const fatalError = normalizeError(error) || {
            name: 'Error',
            message: 'Unknown socket ingress failure',
            code: null,
            stack: null,
            cause: null
        };
        const fatalContext = normalizeFatalContext(context);
        const fatalAt = new Date().toISOString();
        const fatalDiagnosticEvent = Object.freeze({
            type: 'client-v2-socket-ingress-fatal',
            source: 'client-v2-socket-gateway',
            emittedAt: fatalAt,
            healthy: false,
            fatalError,
            context: fatalContext
        });

        state = {
            ...state,
            healthy: false,
            connectionState: 'failed',
            lastError: fatalError,
            inbound: {
                ...state.inbound,
                healthy: false,
                fatalError,
                fatalContext,
                fatalAt,
                fatalDiagnosticEvent,
                fatalDiagnosticEventCount: state.inbound.fatalDiagnosticEventCount + 1,
                rejectedCount: state.inbound.rejectedCount + 1,
                lastRejectedEvent: {
                    eventName: fatalContext.eventName,
                    direction: fatalContext.direction || 'unknown',
                    id: fatalContext.id,
                    receivedAt: fatalAt,
                    source: fatalContext.source,
                    sourceDomain: null,
                    canonicalName: null,
                    reason: fatalContext.reason,
                    errors: [fatalError.message]
                }
            }
        };
        return true;
    }

    function markIngressFatal(error, context = {}) {
        const connectionGeneration = context?.connectionGeneration;
        if (!isConnectionGenerationCurrent(connectionGeneration)) {
            suppressStaleFatal();
            throw createStaleConnectionError(connectionGeneration, 'markIngressFatal', state.connectionGeneration);
        }
        const changed = applyFatalState(error, context);
        if (changed && !emitting) {
            emit();
        }
        return state.inbound.fatalError;
    }

    function normalizeRecoverableContext(context = {}) {
        const normalized = context && typeof context === 'object' && !Array.isArray(context)
            ? context
            : { detail: String(context) };
        return Object.freeze({
            source: String(normalized.source || 'SocketGateway'),
            operation: normalized.operation ? String(normalized.operation) : null,
            eventName: normalized.eventName ? String(normalized.eventName) : null,
            direction: normalized.direction ? String(normalized.direction) : null,
            id: normalized.id ?? null,
            owner: normalized.owner ? String(normalized.owner) : null,
            connectionGeneration: normalized.connectionGeneration ?? null,
            reason: normalized.reason ? String(normalized.reason) : 'recoverable-listener-error'
        });
    }

    function createRecoverableDiagnostic(error, context = {}) {
        return Object.freeze({
            type: 'client-v2-socket-listener-recoverable-error',
            source: 'client-v2-socket-gateway',
            emittedAt: new Date().toISOString(),
            healthy: state.healthy === true && state.inbound.healthy === true,
            error: normalizeError(error) || {
                name: 'Error',
                message: 'Unknown recoverable socket listener failure',
                code: null,
                stack: null,
                cause: null
            },
            context: normalizeRecoverableContext(context)
        });
    }

    function recordRecoverableListenerError(error, context = {}) {
        const diagnostic = createRecoverableDiagnostic(error, context);
        state = {
            ...state,
            lastError: diagnostic.error,
            inbound: {
                ...state.inbound,
                recoverableListenerErrorCount: state.inbound.recoverableListenerErrorCount + 1,
                lastRecoverableListenerError: diagnostic
            }
        };
        return diagnostic;
    }

    function recordInboundHandlerFailure(error, context = {}) {
        const diagnostic = Object.freeze({
            ...createRecoverableDiagnostic(error, context),
            type: 'client-v2-socket-inbound-handler-failure'
        });
        state = {
            ...state,
            lastError: diagnostic.error,
            inbound: {
                ...state.inbound,
                handlerFailureCount: state.inbound.handlerFailureCount + 1,
                lastHandlerFailure: diagnostic
            }
        };
    }

    function createInboundHandlerFailure(failures, eventName, interruption) {
        const cause = failures.length === 1
            ? failures[0].error
            : new AggregateError(failures.map((failure) => failure.error), `${failures.length} inbound ${eventName} handlers failed`);
        const error = new Error(
            `[ClientV2] SocketGateway inbound ${eventName} handler failed in ${failures.map((failure) => failure.owner).join(', ')}`,
            { cause }
        );
        error.code = 'CLIENT_V2_INBOUND_HANDLER_FAILED';
        error.failures = Object.freeze(failures.map((failure) => Object.freeze({
            owner: failure.owner,
            error: failure.error
        })));
        error.interruption = interruption;
        inboundHandlerFailures.add(error);
        return error;
    }

    function recordRecoverableSubscriberError(error, context = {}) {
        const diagnostic = createRecoverableDiagnostic(error, context);
        state = {
            ...state,
            lastError: diagnostic.error,
            inbound: {
                ...state.inbound,
                recoverableSubscriberErrorCount: state.inbound.recoverableSubscriberErrorCount + 1,
                lastRecoverableSubscriberError: diagnostic
            }
        };
        return diagnostic;
    }

    function emit() {
        emitting = true;
        const snapshot = cloneState();
        for (const listener of listeners) {
            try {
                const result = listener(snapshot);
                if (result && typeof result.then === 'function') {
                    result.catch((error) => {
                        if (!isConnectionGenerationCurrent(snapshot.connectionGeneration)) {
                            return;
                        }
                        recordRecoverableSubscriberError(error, {
                            source: 'SocketGateway.subscribe',
                            operation: 'state-listener',
                            connectionGeneration: snapshot.connectionGeneration,
                            reason: 'socket-gateway-subscriber-error'
                        });
                    });
                }
            } catch (error) {
                recordRecoverableSubscriberError(error, {
                    source: 'SocketGateway.subscribe',
                    operation: 'state-listener',
                    connectionGeneration: snapshot.connectionGeneration,
                    reason: 'socket-gateway-subscriber-error'
                });
            }
        }
        emitting = false;
    }

    function setState(patch) {
        state = {
            ...state,
            ...patch
        };
        emit();
    }

    function setInboundState(patch) {
        setState({
            inbound: {
                ...state.inbound,
                ...patch,
                listenerCount: inboundListeners.size
            }
        });
    }

    function summarizeInboundEnvelope(envelope = {}) {
        const eventName = String(envelope.event || '').trim() || null;
        const direction = String(envelope.direction || '').trim() ||
            (envelope.id !== undefined && envelope.id !== null ? 'response' : 'push');
        return {
            eventName,
            direction,
            id: envelope.id ?? null,
            receivedAt: envelope.receivedAt || new Date().toISOString(),
            source: envelope.source || 'unknown',
            sourceDomain: envelope.sourceDomain || null
        };
    }

    function rejectInboundEnvelope(validation, summary, connectionGeneration) {
        assertConnectionGeneration(connectionGeneration, 'rejectInboundEnvelope');
        const sourceDomain = validation.sourceDomain
            ? validation.sourceDomain
            : summary.sourceDomain
                ? summary.sourceDomain
                : null;
        const eventLabel = validation.canonicalName
            ? validation.canonicalName
            : summary.eventName
                ? summary.eventName
                : 'socket event';
        const rejected = {
            ...summary,
            connectionGeneration,
            canonicalName: validation.canonicalName || null,
            sourceDomain,
            reason: validation.reason || 'invalid-non-chat-socket-contract',
            errors: Array.isArray(validation.errors) ? [...validation.errors] : []
        };

        setInboundState({
            rejectedCount: state.inbound.rejectedCount + 1,
            lastRejectedEvent: rejected
        });

        const error = new Error(`[ClientV2] Rejected ${eventLabel}: ${rejected.errors.join('; ')}`);
        markIngressFatal(error, {
            source: 'SocketGateway.publishInboundEvent',
            operation: 'validate-inbound-envelope',
            eventName: summary.eventName,
            direction: summary.direction,
            id: summary.id,
            connectionGeneration,
            reason: rejected.reason
        });
        throw error;
    }
    function transitionIngressConnection(context = {}, connected) {
        const connectionGeneration = state.connectionGeneration + 1;
        const reason = String(context.reason || (connected ? 'new-connection' : 'connection-ended'));
        const previous = connection;
        connection = openConnection(connectionGeneration);
        if (previous) observeConnectionRetirement(previous.scope, previous.retire(reason), `connection:${previous.generation}`, previous.generation, reason);
        let cancelledRequestCount = 0;
        for (const pending of pendingRequests) {
            if (pending.connectionGeneration >= connectionGeneration || pending.settled) {
                continue;
            }
            pending.settled = true;
            pendingRequests.delete(pending);
            cancelledRequestCount += 1;
            pending.stopRetry();
            try { pending.cancel(); }
            catch (error) { pending.reject(error); }
        }
        const resetRecord = Object.freeze({
            resetAt: new Date().toISOString(),
            reason,
            connectionGeneration,
            previousConnectionGeneration: state.connectionGeneration,
            previousFatalError: state.inbound.fatalError,
            previousFatalContext: state.inbound.fatalContext,
            previousFatalAt: state.inbound.fatalAt
        });
        setState({
            connectionGeneration,
            healthy: connected,
            connectionState: connected ? 'connecting' : 'disconnected',
            outstandingRequests: 0,
            lastError: null,
            inbound: {
                ...state.inbound,
                healthy: connected,
                fatalError: null,
                fatalContext: null,
                fatalAt: null,
                fatalDiagnosticEvent: null,
                ingressResetCount: state.inbound.ingressResetCount + 1,
                generationCancelledRequestCount:
                    state.inbound.generationCancelledRequestCount + cancelledRequestCount,
                lastIngressReset: resetRecord
            }
        });
        return connectionGeneration;
    }


    function recordInboundTolerance({ kind, eventName, fields = [], connectionGeneration }) {
        if (!isConnectionGenerationCurrent(connectionGeneration)) {
            recordStaleEnvelopeDiscard();
            throw createStaleConnectionError(connectionGeneration, 'recordInboundTolerance', state.connectionGeneration);
        }
        if (!['unknown-event', 'unknown-fields'].includes(kind)) throw new TypeError('Unknown inbound tolerance kind');
        setInboundState({
            unknownEventIgnoredCount: state.inbound.unknownEventIgnoredCount + (kind === 'unknown-event' ? 1 : 0),
            unknownFieldDroppedCount: state.inbound.unknownFieldDroppedCount + (kind === 'unknown-fields' ? fields.length : 0),
            lastToleratedInbound: { kind, eventName, fields: [...fields], connectionGeneration }
        });
    }

    return Object.freeze({
        captureConnectionScope(expectedConnectionGeneration) {
            assertConnectionGeneration(expectedConnectionGeneration, 'captureConnectionScope');
            return connection.scope;
        },
        captureConnectionLease(expectedConnectionGeneration) {
            assertConnectionGeneration(expectedConnectionGeneration, 'captureConnectionLease');
            if (typeof transport?.getConnectionSocket !== 'function') {
                throw new TypeError('[ClientV2] Transport does not expose its connection socket');
            }
            const socket = transport.getConnectionSocket();
            return registerConnectionLease(expectedConnectionGeneration, socket);
        },
        tryCaptureConnectionLease(expectedConnectionGeneration) {
            assertConnectionGeneration(expectedConnectionGeneration, 'tryCaptureConnectionLease');
            if (state.inbound.fatalError) throw createFatalRuntimeError('tryCaptureConnectionLease');
            const unavailable = () => Object.freeze({ outcome: 'unavailable', reason: 'connection-unavailable' });
            if (transport === null) return unavailable();
            if (typeof transport.getConnectionSocket !== 'function') {
                throw new TypeError('[ClientV2] Transport does not expose its connection socket');
            }
            let socket;
            try {
                socket = transport.getConnectionSocket();
            } catch (error) {
                if (error?.code !== 'SOCKET_SEND_UNAVAILABLE') throw error;
                return unavailable();
            }
            return Object.freeze({ outcome: 'available', value: registerConnectionLease(expectedConnectionGeneration, socket) });
        },
        assertConnectionLease,
        isOwnedIngressCancellation,
        isOwnedConnectionCancellation(error, lease) {
            requireConnectionLease(lease);
            return lease.isCancellation(error);
        },
        isInboundHandlerFailure(error) {
            return inboundHandlerFailures.has(error);
        },
        isOwnedRequestRejection(error, lease, eventName) {
            requireConnectionLease(lease);
            const rejection = requestRejections.get(error);
            return !!rejection && rejection.lease === lease && rejection.eventName === eventName;
        },
        getState() {
            return cloneState();
        },

        getInboundDiagnostics() {
            return {
                ...state.inbound,
                admittedConnectionLeaseCount,
                connectionOwnerPendingAcquisitionCount: pendingOwnerAcquisitionCount(),
                connectionGeneration: state.connectionGeneration,
                source: 'client-v2-socket-gateway-inbound-events',
                listenerCount: inboundListeners.size,
                nonChatRegistry: nonChatRegistry.getDiagnostics()
            };
        },

        isHealthy() {
            return state.healthy === true && state.inbound.healthy === true;
        },

        markIngressFatal,
        isConnectionGenerationCurrent,

        assertConnectionGeneration,


        beginIngressConnection(context = {}) {
            return transitionIngressConnection(context, true);
        },

        endIngressConnection(context = {}) {
            return transitionIngressConnection(context, false);
        },

        subscribe(listener) {
            if (typeof listener !== 'function') {
                throw new Error('[ClientV2] SocketGateway.subscribe requires a listener function');
            }

            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },

        configureScheduler(nextScheduler) {
            if (typeof nextScheduler?.scheduleTimeout !== 'function' || typeof nextScheduler.clearScheduledTimeout !== 'function') {
                throw new TypeError('[ClientV2] SocketGateway.configureScheduler requires scheduleTimeout and clearScheduledTimeout');
            }
            if (scheduler !== null) {
                throw new Error('[ClientV2] SocketGateway scheduler is already configured');
            }
            scheduler = {
                scheduleTimeout: nextScheduler.scheduleTimeout,
                clearScheduledTimeout: nextScheduler.clearScheduledTimeout
            };
        },

        attachTransport(nextTransport) {
            const normalizedTransport = nextTransport || null;
            if (transport === normalizedTransport) {
                return;
            }

            transport = normalizedTransport;
            setState({
                attached: !!transport,
                outstandingRequests: transport ? state.outstandingRequests : 0,
                healthy: state.inbound.healthy
            });
        },

        setConnectionState(connectionState) {
            setState({
                connectionState: String(connectionState || 'idle')
            });
        },

        fail(error) {
            markIngressFatal(error, {
                source: 'SocketGateway.fail',
                operation: 'transport-fail',
                connectionGeneration: state.connectionGeneration,
                reason: 'socket-gateway-fail'
            });
        },

        async publishInboundEvent(envelope = {}, options = {}) {
            const connectionGeneration = options?.connectionGeneration;
            if (!isConnectionGenerationCurrent(connectionGeneration)) {
                recordStaleEnvelopeDiscard();
                throw createStaleConnectionError(connectionGeneration, 'publishInboundEvent', state.connectionGeneration);
            }
            ensureHealthy('publishInboundEvent');
            if (Object.prototype.hasOwnProperty.call(envelope, 'eventName')) {
                const error = new Error('[ClientV2] SocketGateway.publishInboundEvent requires canonical envelope.event');
                markIngressFatal(error, {
                    source: 'SocketGateway.publishInboundEvent',
                    operation: 'validate-inbound-envelope',
                    eventName: null,
                    direction: String(envelope.direction || ''),
                    id: envelope.id ?? null,
                    connectionGeneration,
                    reason: 'malformed-inbound-envelope'
                });
                throw error;
            }
            const summary = summarizeInboundEnvelope(envelope);
            if (!summary.eventName) {
                const error = new Error('[ClientV2] SocketGateway.publishInboundEvent requires non-empty canonical envelope.event');
                markIngressFatal(error, {
                    source: 'SocketGateway.publishInboundEvent',
                    operation: 'validate-inbound-envelope',
                    eventName: null,
                    direction: summary.direction,
                    id: summary.id,
                    connectionGeneration,
                    reason: 'malformed-inbound-envelope'
                });
                throw error;
            }
            const publishedEnvelope = {
                ...envelope,
                event: summary.eventName,
                direction: summary.direction,
                receivedAt: summary.receivedAt,
                source: summary.source,
                connectionGeneration
            };
            if (summary.sourceDomain) {
                publishedEnvelope.sourceDomain = summary.sourceDomain;
            }

            const nonChatValidation = nonChatRegistry.validateEnvelope(publishedEnvelope);
            assertConnectionGeneration(connectionGeneration, 'publishInboundEvent validation');
            if (nonChatValidation.known && !nonChatValidation.accepted) {
                rejectInboundEnvelope(nonChatValidation, summary, connectionGeneration);
            }
            if (nonChatValidation.known && nonChatValidation.accepted) {
                if (nonChatValidation.droppedFields.length) recordInboundTolerance({ kind: 'unknown-fields', eventName: summary.eventName, fields: nonChatValidation.droppedFields, connectionGeneration });
                publishedEnvelope.canonicalName = nonChatValidation.canonicalName;
                publishedEnvelope.sourceDomain = nonChatValidation.sourceDomain;
                publishedEnvelope.data = nonChatValidation.dto;
            }
            const deliveredEnvelope = Object.freeze(publishedEnvelope);

            setInboundState({
                publishedCount: state.inbound.publishedCount + 1,
                lastPublishedEvent: {
                    ...summary,
                    connectionGeneration
                }
            });

            const registrations = [...inboundListeners];
            const handlerFailures = [];
            try {
                for (const registration of registrations) {
                    assertConnectionGeneration(connectionGeneration, 'publishInboundEvent listener dispatch');
                    ensureHealthy('publishInboundEvent listener dispatch');
                    try {
                        const result = registration.listener(deliveredEnvelope);
                        if (result && typeof result.then === 'function') {
                            await result;
                        }
                        assertConnectionGeneration(connectionGeneration, 'publishInboundEvent listener completion');
                    } catch (error) {
                        if (isOwnedIngressCancellation(error, connectionGeneration)) throw error;
                        if (!isConnectionGenerationCurrent(connectionGeneration)) {
                            recordStaleEnvelopeDiscard();
                            throw createStaleConnectionError(
                                connectionGeneration,
                                'publishInboundEvent listener completion',
                                state.connectionGeneration,
                                error
                            );
                        }
                        ensureHealthy('publishInboundEvent listener failure');
                        const context = {
                            source: 'SocketGateway.publishInboundEvent',
                            operation: 'inbound-listener',
                            eventName: summary.eventName,
                            direction: summary.direction,
                            id: summary.id,
                            owner: registration.owner,
                            connectionGeneration
                        };
                        if (registration.failureMode === 'best-effort') {
                            recordRecoverableListenerError(error, { ...context, reason: 'socket-gateway-best-effort-listener-error' });
                            continue;
                        }
                        recordInboundHandlerFailure(error, { ...context, reason: 'socket-gateway-inbound-handler-failure' });
                        handlerFailures.push({ owner: registration.owner, error });
                    }
                }
            } catch (interruption) {
                if (handlerFailures.length) {
                    throw createInboundHandlerFailure(handlerFailures, summary.eventName, interruption);
                }
                throw interruption;
            }
            if (handlerFailures.length) {
                throw createInboundHandlerFailure(handlerFailures, summary.eventName, null);
            }

            return {
                delivered: registrations.length,
                event: summary,
                recoverableListenerErrorCount: state.inbound.recoverableListenerErrorCount
            };
        },

        subscribeInboundEvents(listener, metadata = {}) {
            if (typeof listener !== 'function') {
                throw new Error('[ClientV2] SocketGateway.subscribeInboundEvents requires a listener function');
            }
            const owner = String(metadata?.owner || '').trim();
            if (!owner) {
                throw new Error('[ClientV2] SocketGateway.subscribeInboundEvents requires metadata.owner');
            }
            const failureMode = metadata?.failureMode === undefined ? 'blocking' : metadata.failureMode;
            if (failureMode !== 'blocking' && failureMode !== 'best-effort') {
                throw new Error('[ClientV2] SocketGateway.subscribeInboundEvents metadata.failureMode must be blocking or best-effort');
            }
            ensureHealthy('subscribeInboundEvents');

            const registration = Object.freeze({ listener, owner, failureMode });
            inboundListeners.add(registration);
            setInboundState({
                listenerCount: inboundListeners.size
            });
            return () => {
                inboundListeners.delete(registration);
                setInboundState({
                    listenerCount: inboundListeners.size
                });
            };
        },

        recordInboundEventAccepted(event = {}) {
            const connectionGeneration = event?.connectionGeneration;
            if (!isConnectionGenerationCurrent(connectionGeneration)) {
                recordStaleEnvelopeDiscard();
                throw createStaleConnectionError(connectionGeneration, 'recordInboundEventAccepted', state.connectionGeneration);
            }
            ensureHealthy('recordInboundEventAccepted');
            setInboundState({
                acceptedCount: state.inbound.acceptedCount + 1,
                lastAcceptedEvent: {
                    ...summarizeInboundEnvelope(event),
                    connectionGeneration,
                    canonicalName: event?.canonicalName || null
                }
            });
        },

        recordInboundTolerance,

        recordInboundEventRejected(event = {}) {
            const connectionGeneration = event?.connectionGeneration;
            if (!isConnectionGenerationCurrent(connectionGeneration)) {
                recordStaleEnvelopeDiscard();
                throw createStaleConnectionError(connectionGeneration, 'recordInboundEventRejected', state.connectionGeneration);
            }
            const reason = event?.reason || 'unknown';
            setInboundState({
                rejectedCount: state.inbound.rejectedCount + 1,
                unexpectedUnsolicitedCount: state.inbound.unexpectedUnsolicitedCount +
                    (reason === 'unexpected-unsolicited-event' ? 1 : 0),
                unroutedRegisteredCount: state.inbound.unroutedRegisteredCount +
                    (reason === 'registered-event-has-no-route' ? 1 : 0),
                lastRejectedEvent: {
                    ...summarizeInboundEnvelope(event),
                    connectionGeneration,
                    canonicalName: event?.canonicalName || null,
                    reason,
                    errors: Array.isArray(event?.errors) ? [...event.errors] : []
                }
            });
        },

        recordInboundUnavailable({ afterReady = false, eventName = null, connectionGeneration } = {}) {
            if (!isConnectionGenerationCurrent(connectionGeneration)) {
                recordStaleEnvelopeDiscard();
                throw createStaleConnectionError(connectionGeneration, 'recordInboundUnavailable', state.connectionGeneration);
            }
            setInboundState({
                unavailableBeforeReadyCount: state.inbound.unavailableBeforeReadyCount + (afterReady ? 0 : 1),
                unavailableAfterReadyCount: state.inbound.unavailableAfterReadyCount + (afterReady ? 1 : 0),
                lastRejectedEvent: {
                    eventName,
                    direction: 'push',
                    id: null,
                    connectionGeneration,
                    receivedAt: new Date().toISOString(),
                    source: 'SocketIngressDispatcher',
                    reason: afterReady ? 'client-v2-socket-gateway-unavailable-after-ready' : 'client-v2-socket-gateway-unavailable-before-ready',
                    errors: []
                }
            });
        },

        request(eventName, payload = {}, options = {}) {
            const { rateLimitRetrySignal, ...transportOptions } = options;
            if (rateLimitRetrySignal !== undefined && !(rateLimitRetrySignal instanceof AbortSignal)) {
                throw new TypeError('[ClientV2] SocketGateway.request rateLimitRetrySignal must be an AbortSignal');
            }
            const connectionLease = options.connectionLease;
            const retained = connectionLease === undefined ? null : requireConnectionLease(connectionLease);
            if (retained) assertConnectionLease(connectionLease, `request ${eventName}`);
            const connectionGeneration = retained?.generation ?? (options?.expectedConnectionGeneration == null
                ? state.connectionGeneration
                : Number(options.expectedConnectionGeneration));
            assertConnectionGeneration(connectionGeneration, `request ${String(eventName || 'unknown event')}`);
            ensureHealthy(`request ${String(eventName || 'unknown event')}`);
            const requestTransport = transport;
            if (!requestTransport || typeof requestTransport.request !== 'function') {
                const error = new Error(`[ClientV2] SocketGateway.request is not attached for ${String(eventName || 'unknown event')}`);
                if (state.connectionState !== 'connected') {
                    error.code = 'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE';
                    markExpectedPrecondition(error);
                }
                throw error;
            }

            setState({
                outstandingRequests: state.outstandingRequests + 1,
                lastError: null
            });

            const settle = () => new Promise((resolve, reject) => {
                const pending = {
                    connectionGeneration,
                    connectionLease,
                    requestId: null,
                    eventName: String(eventName || 'unknown event'),
                    settled: false,
                    retryTimer: null,
                    refusal: null,
                    reject,
                    cancel: () => {
                        if (retained) return assertConnectionLease(connectionLease, `request ${eventName}`);
                        throw createStaleConnectionError(connectionGeneration, `request ${eventName}`, connection.generation);
                    },
                    stopLeasedWait: () => {
                        if (pending.settled || pending.retryTimer === null) return;
                        finish();
                        try { pending.cancel(); } catch (retirement) { reject(retirement); }
                    },
                    stopRetry: () => {
                        if (pending.retryTimer !== null) scheduler.clearScheduledTimeout(pending.retryTimer);
                        pending.retryTimer = null;
                        rateLimitRetrySignal?.removeEventListener('abort', abortRetry);
                    }
                };
                const finish = () => {
                    pending.settled = true;
                    pending.stopRetry();
                    pendingRequests.delete(pending);
                    setState({ outstandingRequests: Math.max(0, state.outstandingRequests - 1) });
                };
                const fail = (error) => {
                    finish();
                    if (retained) {
                        try { assertConnectionLease(connectionLease, `request ${eventName} settlement`); }
                        catch (retirement) { reject(retirement); return; }
                        if (pending.requestId && requestTransport.isServerResponseError?.(error, {
                            socket: retained.socket, eventName, requestId: pending.requestId
                        })) requestRejections.set(error, { lease: connectionLease, eventName });
                    }
                    if (!isConnectionGenerationCurrent(connectionGeneration)) {
                        reject(createStaleConnectionError(connectionGeneration, `request ${pending.eventName}`, state.connectionGeneration));
                        return;
                    }
                    setState({ lastError: normalizeError(error) });
                    reject(error);
                };
                function abortRetry() {
                    if (pending.settled || pending.retryTimer === null) return;
                    fail(pending.refusal);
                }
                const retry = () => {
                    pending.retryTimer = null;
                    if (pending.settled) return;
                    if (retained) {
                        try { assertConnectionLease(connectionLease, `request ${eventName} rate-limit retry`); }
                        catch (retirement) { finish(); reject(retirement); return; }
                    }
                    if (!isConnectionGenerationCurrent(connectionGeneration)) {
                        finish();
                        reject(createStaleConnectionError(connectionGeneration, `request ${pending.eventName}`, state.connectionGeneration));
                        return;
                    }
                    issue();
                };
                const issue = () => {
                    let transportPromise;
                    try {
                        transportPromise = Promise.resolve(requestTransport.request(eventName, payload, {
                            ...transportOptions,
                            expectedConnectionGeneration: connectionGeneration,
                            ...(retained ? { expectedConnectionSocket: retained.socket } : {}),
                            onRegistered(id) {
                                pending.requestId = id;
                                options.onRegistered?.(id);
                            }
                        }));
                    } catch (error) {
                        transportPromise = Promise.reject(error);
                    }
                    transportPromise.then(
                        (value) => {
                            if (pending.settled) {
                                return;
                            }
                            finish();
                        if (retained) {
                            try { assertConnectionLease(connectionLease, `request ${eventName} settlement`); }
                            catch (error) { reject(error); return; }
                        }
                        if (!isConnectionGenerationCurrent(connectionGeneration)) {
                            reject(createStaleConnectionError(connectionGeneration, `request ${pending.eventName}`, state.connectionGeneration));
                            return;
                        }
                        const validation = nonChatRegistry.validateEnvelope(value);
                        if (validation.known && !validation.accepted) {
                            const error = new TypeError(`Invalid socket response: ${validation.errors.join('; ')}`);
                            reject(error);
                            return;
                        }
                        if (validation.known) {
                            if (validation.droppedFields.length) recordInboundTolerance({ kind: 'unknown-fields', eventName: validation.eventName, fields: validation.droppedFields, connectionGeneration });
                            resolve({ ...value, data: validation.dto });
                        } else resolve(value);
                        },
                        (error) => {
                            if (pending.settled) {
                                return;
                            }
                            const retryAfterMs = e2eeDeliveryRetryAfterMs(error);
                            if (retryAfterMs === null || rateLimitRetrySignal?.aborted || !isConnectionGenerationCurrent(connectionGeneration)) {
                                fail(error);
                                return;
                            }
                            if (retained) {
                                try { assertConnectionLease(connectionLease, `request ${eventName} rate-limit wait`); }
                                catch (retirement) { fail(retirement); return; }
                            }
                            if (scheduler === null) {
                                fail(new Error('[ClientV2] SocketGateway cannot honour the E2EE delivery retryAfterMs without a configured scheduler', { cause: error }));
                                return;
                            }
                            pending.refusal = error;
                            console.debug('[ClientV2] SocketGateway request waiting for the E2EE delivery rate limit', {
                                eventName: pending.eventName,
                                retryAfterMs,
                                maxRequests: error.details.maxRequests,
                                windowMs: error.details.windowMs
                            });
                            pending.retryTimer = scheduler.scheduleTimeout(retry, retryAfterMs);
                        }
                    );
                };
                pendingRequests.add(pending);
                rateLimitRetrySignal?.addEventListener('abort', abortRetry);
                issue();
            });
            return retained ? connectionLease.wait(`request ${eventName}`, settle) : settle();
        },

        async sendBinary(binaryData, options = {}) {
            const connectionLease = options.connectionLease;
            assertConnectionLease(connectionLease, 'sendBinary');
            ensureHealthy('sendBinary');
            const binaryTransport = transport;
            if (!binaryTransport || typeof binaryTransport.sendBinary !== 'function') {
                throw new Error('[ClientV2] SocketGateway.sendBinary is not attached');
            }

            const result = await binaryTransport.sendBinary(binaryData, options);
            assertConnectionLease(connectionLease, 'sendBinary completion');
            return result;
        }
    });
}

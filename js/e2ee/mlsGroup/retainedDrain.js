import { isHistoricalApplicationForwardSecrecyLoss, isRemovedSenderApplicationError, isSenderMismatchApplicationError, isSetAsideApplicationReceipt, isTerminalRoomMlsLocalReadError } from '../conversationCrypto/errors.js';

export const STATES = Object.freeze({ QUEUED: 'queued', RUNNING: 'running', WAITING: 'waiting-to-retry', COMPLETE: 'complete' });
export const EVENTS = Object.freeze({ QUEUE: 'queue', START: 'start', ADDRESS: 'address', SETTLE: 'settle', FINISH: 'finish', WAIT: 'wait', FAIL: 'fail', READY: 'ready', RECONNECT: 'reconnect', USER_ACTION: 'user-action' });
export const OUTCOMES = Object.freeze({ READ: 'read', SETTLED: 'already-settled', UNAVAILABLE: 'permanently-unavailable', RETRY: 'still-to-retry' });
export const UNAVAILABLE_REASONS = Object.freeze(['terminal-decrypt-failure', 'forward-generation-gap', 'sender-device-removed', 'sender-mismatch', 'group-keys-missing-or-damaged', 'mailbox-event-undeliverable']);
export const RETRY_REASONS = Object.freeze(['temporary-mailbox-read', 'temporary-server-failure', 'temporary-worker-failure']);
const RETRY_TRIGGERS = Object.freeze([EVENTS.READY, EVENTS.RECONNECT, EVENTS.USER_ACTION]);

export function outcome(kind, reason = null, code = null) {
    if (!Object.values(OUTCOMES).includes(kind)) throw new TypeError('Unknown retained event outcome');
    if (kind === OUTCOMES.UNAVAILABLE && !UNAVAILABLE_REASONS.includes(reason)) throw new TypeError('Unknown permanent unavailability reason');
    if (kind === OUTCOMES.RETRY && !RETRY_REASONS.includes(reason)) throw new TypeError('Unknown retry reason');
    return Object.freeze({ kind, reason, code });
}

export function classifyFailure(error, operation = 'worker') {
    const code = String(error?.code ?? 'decrypt_failed');
    if (isHistoricalApplicationForwardSecrecyLoss(error)) return outcome(OUTCOMES.UNAVAILABLE, 'forward-generation-gap', code);
    if (isSenderMismatchApplicationError(error)) return outcome(OUTCOMES.UNAVAILABLE, 'sender-mismatch', code);
    if (isRemovedSenderApplicationError(error)) return outcome(OUTCOMES.UNAVAILABLE, 'sender-device-removed', code);
    if (isTerminalRoomMlsLocalReadError(error)) return outcome(OUTCOMES.UNAVAILABLE, 'group-keys-missing-or-damaged', code);
    if (isSetAsideApplicationReceipt(error)) return outcome(OUTCOMES.UNAVAILABLE, 'terminal-decrypt-failure', code);
    const reasons = { mailbox: 'temporary-mailbox-read', server: 'temporary-server-failure', worker: 'temporary-worker-failure' };
    if (!Object.hasOwn(reasons, operation)) throw new TypeError('Unknown retained operation');
    return outcome(OUTCOMES.RETRY, reasons[operation], code);
}

export function applicationOutcome({ eventId, application, failure, settled = null }) {
    const disposition = settled !== null ? outcome(OUTCOMES.SETTLED, settled)
        : failure ? classifyFailure(failure) : application ? outcome(OUTCOMES.READ)
            : outcome(OUTCOMES.RETRY, 'temporary-worker-failure', 'decrypt_result_missing');
    return Object.freeze({ eventId: String(eventId), ...disposition });
}

export function planApplications(events, outcomes) {
    if (!Array.isArray(outcomes)) throw new TypeError('Retained application outcomes must be an array');
    if (new Set(events.map(event => String(event.eventId))).size !== events.length) throw new Error('Addressed retained events must be unique');
    const byId = new Map();
    for (const value of outcomes) {
        if (typeof value.eventId !== 'string' || !value.eventId.length || byId.has(value.eventId)) throw new Error('Retained outcomes must name each event once');
        byId.set(value.eventId, outcome(value.kind, value.reason, value.code));
    }
    if (byId.size !== events.length) throw new Error('Retained outcomes must name every addressed event');
    const settlements = events.map(event => {
        const disposition = byId.get(String(event.eventId));
        if (!disposition) throw new Error('Retained outcome has no addressed event');
        return Object.freeze({ event, disposition });
    });
    return Object.freeze({ settlements: Object.freeze(settlements), retry: settlements.some(value => value.disposition.kind === OUTCOMES.RETRY) });
}

export function createDrain(request) {
    return Object.freeze({ status: STATES.QUEUED, request, activeRequest: null, events: Object.freeze({}),
        remaining: outcome(OUTCOMES.RETRY, 'temporary-mailbox-read'), retryTriggers: RETRY_TRIGGERS });
}

function sameRequest(left, right) {
    return left?.roomId === right?.roomId && left?.mlsGroupId === right?.mlsGroupId && left?.throughEpoch === right?.throughEpoch
        && left?.historyEndEventId === right?.historyEndEventId;
}

export function transition(state, event) {
    if (!Object.values(STATES).includes(state.status) || !Object.values(EVENTS).includes(event.type)) throw new TypeError('Unknown retained drain transition');
    switch (event.type) {
        case EVENTS.QUEUE:
            return Object.freeze({ ...state, request: event.request,
                status: state.status === STATES.RUNNING ? STATES.RUNNING : STATES.QUEUED });
        case EVENTS.READY:
        case EVENTS.RECONNECT:
        case EVENTS.USER_ACTION:
            return state.status === STATES.WAITING ? Object.freeze({ ...state, status: STATES.QUEUED }) : state;
        case EVENTS.START:
            if (state.status !== STATES.QUEUED) throw new Error('Only a queued drain can start');
            return Object.freeze({ ...state, status: STATES.RUNNING, activeRequest: state.request, events: Object.freeze({}),
                remaining: outcome(OUTCOMES.RETRY, 'temporary-mailbox-read') });
        case EVENTS.ADDRESS: {
            if (state.status !== STATES.RUNNING) throw new Error('Only a running drain admits events');
            const events = { ...state.events };
            for (const eventId of event.eventIds) events[String(eventId)] = outcome(OUTCOMES.RETRY, 'temporary-worker-failure');
            return Object.freeze({ ...state, events: Object.freeze(events) });
        }
        case EVENTS.SETTLE:
            if (state.status !== STATES.RUNNING || !Object.hasOwn(state.events, String(event.eventId))) throw new Error('Retained outcome has no addressed event');
            return Object.freeze({ ...state, events: Object.freeze({ ...state.events, [String(event.eventId)]: outcome(event.outcome.kind, event.outcome.reason, event.outcome.code) }) });
        case EVENTS.WAIT:
            if (state.status !== STATES.RUNNING) throw new Error('Only a running drain can wait');
            return Object.freeze({ ...state, remaining: outcome(OUTCOMES.RETRY, event.reason) });
        case EVENTS.FAIL:
            return Object.freeze({ ...state, status: STATES.WAITING,
                remaining: outcome(OUTCOMES.RETRY, event.reason ?? state.remaining?.reason ?? 'temporary-worker-failure', event.code ?? null) });
        case EVENTS.FINISH: {
            if (state.status !== STATES.RUNNING) throw new Error('Only a running drain can finish');
            const retry = Object.values(state.events).some(value => value.kind === OUTCOMES.RETRY);
            return Object.freeze({ ...state, remaining: null,
                status: retry ? STATES.WAITING : sameRequest(state.request, state.activeRequest) ? STATES.COMPLETE : STATES.QUEUED });
        }
    }
}

export function mayDetach(state) {
    return state === null || state.status === STATES.COMPLETE;
}

export function currentUnavailableEvents(evidence, readableEventIds) {
    return evidence.filter(record => record.eventKind === 'application' && !readableEventIds.has(String(record.eventId)));
}

export function presentation(state) {
    return Object.freeze({ status: state.status === STATES.COMPLETE ? 'complete' : state.status === STATES.RUNNING ? 'draining' : 'pending',
        unavailableEventIds: Object.freeze(Object.entries(state.events).filter(([, value]) => value.kind === OUTCOMES.UNAVAILABLE).map(([eventId]) => eventId)),
        retryTriggers: state.status === STATES.WAITING || state.status === STATES.QUEUED ? state.retryTriggers : Object.freeze([]) });
}

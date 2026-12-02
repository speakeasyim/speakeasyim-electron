import { workerLossLogLevel } from '../../client-v2/shared/preconditionErrorCodes.js';
import { isUnverifiedUserRootChangeError } from '../conversationCrypto/errors.js';
import { ROOM_EVENT_LISTENER_FIELDS, ROOM_LEFT_CAUSES } from './roomMediaEpoch.js';
import { isRoomCaptureCancellation, ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE } from '../../../shared/roomAuthorityTransitionContract.mjs';
import { ROOM_MLS_LOCAL_STATE_LOST_CODE, createLocalRoomMlsStateLostError, isExpectedRoomCatchUpFailure } from './errors.js';
import { ROOM_MLS_STATE_REFUSAL_CODES, isRoomMlsStateRefusalCode, assertRoomMlsStateResult, roomMlsStateAvailable, roomMlsStateRefused } from '../../../shared/e2eeDeliveryContract.mjs';

export const ROOM_ACTOR_EVENTS = Object.freeze([
    'Head', 'JoinRequested', 'CatchUpRequested', 'ResetGateOpened', 'EpochApplied', 'LocalLeafRemoved',
    'LocalStateReset', 'IncarnationObserved', 'ScopeRequired', 'AccessLost', 'ConnectionChanged', 'OpSettled', 'LeafRemovalRequired',
    'LocalStateResyncRequested'
]);
export const ROOM_RESET_LIFECYCLE_EVENTS = Object.freeze(['RoomResetStarted', 'RoomReset', 'RoomResetFailed', 'RoomLocalStateLost']);
const ROOM_STATE_PAGE_CHANGED_CODE = 'E2EE_ROOM_STATE_PAGE_CHANGED';
const ROOM_MLS_ATTEMPT_STALE_CODE = 'E2EE_ROOM_MLS_ATTEMPT_STALE';
const NATIVE_STATE_DISPOSITIONS = Object.freeze(['kept', 'detached', 'retired']);

function revision(value) {
    return BigInt(value);
}

export function classifyRoomAuthorityScope(current, next) {
    if (!current) return 'adopt';
    const nextRevision = revision(next.serverAuthorityRevision);
    const currentRevision = revision(current.serverAuthorityRevision);
    if (next.roomIncarnationId === current.roomIncarnationId) {
        if (nextRevision <= currentRevision) return 'historical';
        return nextRevision === currentRevision + 1n ? 'next' : 'gap';
    }
    return nextRevision > currentRevision ? 'reset' : 'historical';
}

function freezeScope(scope) {
    return Object.freeze({ roomIncarnationId: scope.roomIncarnationId, serverAuthorityRevision: scope.serverAuthorityRevision });
}

export function roomActorConnection(state) {
    return Object.freeze({ connectionGeneration: state.connectionGeneration, ready: state.attached === true && state.healthy === true });
}

function errorFields(error) {
    return { code: error?.code ?? null, error: error?.message || String(error) };
}

const isVoiceJoinRequest = request => request.options.reason === 'media';

export class RoomActor {
    #queue = [];
    #draining = false;
    #opSequence = 0;
    #ops = new Map();
    #destroyed = null;
    #sessionRetirement = null;
    #owners = new Set();
    #retirement = null;
    #admittedLease = null;
    #admissions = [];
    #handoffs = [];
    #failedRetirements = [];
    #requestRefusals = new WeakMap();
    #requestCancellations = new WeakSet();
    #authorityReconciliation = null;

    constructor({ serverProfileId, roomId, effects, logger, connection }) {
        this.serverProfileId = serverProfileId;
        this.roomId = roomId;
        this.effects = effects;
        this.logger = logger;
        this.phase = 'Unjoined';
        this.scope = null;
        this.op = null;
        this.leafOp = null;
        this.verified = false;
        this.flags = { resetTarget: null, resume: false, join: [], catchUp: [], reevaluate: false, leafRemoval: false, captured: null };
        this.connection = { generation: connection.connectionGeneration, awaitingReady: connection.ready !== true };
        this.lastError = null;
        this.resumeCount = 0;
        this.tenure = Object.freeze({});
        this.localStateLost = false;
    }

    snapshot() {
        return Object.freeze({
            serverProfileId: this.serverProfileId,
            roomId: this.roomId,
            phase: this.phase,
            scope: this.scope,
            op: this.op ? Object.freeze({ opId: this.op.opId, kind: this.op.kind, waiters: this.op.waiters.length }) : null,
            leafOp: this.leafOp ? Object.freeze({ opId: this.leafOp.opId }) : null,
            flags: Object.freeze({
                resetTarget: this.flags.resetTarget ? this.flags.resetTarget.scope : null,
                resume: this.flags.resume,
                join: this.flags.join.length + this.#handoffs.filter(handoff => handoff.type === 'join').length,
                catchUp: this.flags.catchUp.length + this.#handoffs.filter(handoff => handoff.type === 'catchUp').length,
                reevaluate: this.flags.reevaluate,
                leafRemoval: this.flags.leafRemoval,
                captured: this.flags.captured
            }),
            lastError: this.lastError ? Object.freeze(errorFields(this.lastError)) : null,
            resumeCount: this.resumeCount,
            localStateLost: this.localStateLost,
            retirement: this.#retirement ? Object.freeze({ state: this.#retirement.state, error: this.#retirement.error, failedRootCount: this.#retirement.rootFailures.length, failedReceiptCount: this.#failedRetirements.length }) : null
        });
    }

    post(event) {
        if (!ROOM_ACTOR_EVENTS.includes(event?.type)) throw new TypeError(`[RoomActor] unknown event ${String(event?.type)}`);
        if (this.#destroyed) {
            this.logger.debug?.('[RoomActor] event after destroy dropped', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, type: event.type });
            event.request?.resolve(this.#sessionRetirement.result);
            return;
        }
        this.#queue.push(event);
        if (this.#draining) return;
        this.#draining = true;
        const failures = [];
        try {
            while (true) {
                while (this.#queue.length) {
                    try {
                        this.#handle(this.#queue.shift());
                    } catch (error) {
                        failures.push(error);
                    }
                }
                this.#schedule();
                if (!this.#queue.length) break;
            }
        } finally {
            this.#draining = false;
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, '[RoomActor] event handlers failed');
    }

    requestJoin(options) {
        return this.#postRequest('JoinRequested', options);
    }

    requestCatchUp(options) {
        return this.#postRequest('CatchUpRequested', options);
    }

    #postRequest(type, options) {
        return new Promise((resolve, reject) => {
            const admit = () => this.post({ type, request: { options, resolve, reject } });
            if (options.connectionLease) options.connectionLease.commit('room request admission', admit);
            else admit();
        });
    }

    waitForAdmission() {
        if (this.#sessionRetirement) return Promise.resolve(this.#sessionRetirement.result);
        this.assertActive();
        if (this.#authorityReconciliation?.error) throw this.#authorityReconciliation.error;
        if (this.#authorityReconciliation) return Promise.resolve(roomMlsStateRefused('E2EE_ROOM_AUTHORITY_RETIRED'));
        const retirement = this.#retirement;
        if (!retirement || retirement.state === 'disposed') return null;
        if ((retirement.state === 'failed' || retirement.state === 'waiting') && !this.#rearmRetirement()) throw retirement.error;
        return new Promise((resolve, reject) => this.#admissions.push({ resolve, reject }));
    }

    #settleAdmissions(error = null, result = null) {
        for (const admission of this.#admissions.splice(0)) {
            if (error) admission.reject(error);
            else admission.resolve(result);
        }
    }

    #settleHandoffs(error = null, refusal = null) {
        for (const { type, request } of this.#handoffs.splice(0)) {
            if (error) request.reject(error);
            else if (refusal) this.#resolveRequest(request, refusal);
            else this.flags[type].push(request);
        }
    }

    #resolveRequest(request, value) {
        try {
            if (request.options.connectionLease) request.options.connectionLease.commit('room request publication', () => request.resolve(value));
            else request.resolve(value);
        } catch (error) {
            request.reject(error);
        }
    }

    async waitForOperations() {
        await Promise.all([...this.#ops.values()].map(op => op.settled));
        await Promise.all([...this.#owners].map(owner => owner.rawSettlement));
        if (this.#authorityReconciliation) await this.#authorityReconciliation.settled;
        if (this.#sessionRetirement) await this.#sessionRetirement.settled;
        else if (this.#retirement) await this.#retirement.settled;
    }

    reconcileAuthorityTurns(rebind = false) {
        if (this.#authorityReconciliation) {
            if (rebind) this.#authorityReconciliation.rebind = true;
            return this.#authorityReconciliation;
        }
        const reconciliation = { state: 'pending', error: null, settled: null, rebind: false };
        this.#authorityReconciliation = reconciliation;
        reconciliation.settled = Promise.resolve().then(async () => {
            do {
                reconciliation.rebind = false;
                await this.effects.reobserveRetirement(this.captureRetirementLease());
            } while (reconciliation.rebind);
            reconciliation.state = 'settled';
            this.#authorityReconciliation = null;
            if (!this.#destroyed) this.#schedule();
        }).catch(error => {
            reconciliation.state = 'failed';
            reconciliation.error = error;
            this.lastError = error;
            throw error;
        });
        reconciliation.settled.catch(() => {});
        return reconciliation;
    }

    admitOperationOwner(owner) {
        this.#admittedLease = owner.lease;
        this.#owners.add(owner);
        owner.rawSettlement.then(() => this.#owners.delete(owner));
    }

    trackRoomStateFetch(lease, task) {
        const opId = this.#opSequence + 1;
        this.#opSequence = opId;
        const op = { opId, kind: 'stateFetch', input: {}, lease, tenure: lease.tenure, waiters: [], fromPhase: this.phase, superseded: false, settled: null, error: null };
        this.#admittedLease = lease;
        this.#ops.set(opId, op);
        op.settled = Promise.resolve(task).then(
            value => this.#settle(op, { ok: true, value, error: null }),
            error => this.#settle(op, { ok: false, value: null, error })
        );
    }

    admitsTenure(tenure) {
        return !this.#destroyed && this.tenure === tenure && (!this.#retirement || this.#retirement.state === 'disposed');
    }

    captureRetirementLease() {
        if (this.#retirement && this.#retirement.state !== 'disposed') return this.#retirement.lease;
        if (this.#admittedLease?.tenure === this.tenure) return this.#admittedLease;
        const owner = [...this.#owners].find(candidate => candidate.lease.tenure === this.tenure);
        return owner?.lease ?? this.#retirement?.lease ?? this.effects.captureRetirement();
    }

    retirementDispositionFor(tenure) {
        if (this.#sessionRetirement?.tenure === tenure) return this.#sessionRetirement;
        return this.#retirement?.lease.tenure === tenure
            ? Object.freeze({ kind: this.#retirement.kind, result: this.#retirement.result, state: this.#retirement.state, error: this.#retirement.error }) : null;
    }

    async adoptStateRefusal(lease, result) {
        if (this.#sessionRetirement) return this.#sessionRetirement.result;
        if (this.#retirement?.lease.tenure === lease.tenure) {
            if (this.#retirement.kind === 'reset' && result !== this.#retirement.result) this.retireMembership(lease, result);
            return result;
        }
        if (!this.admitsTenure(lease.tenure)) return result;
        this.retireMembership(lease, result);
        return result;
    }

    retireMembership(lease, result = roomMlsStateRefused(ROOM_MLS_STATE_REFUSAL_CODES[0]), { nativeState = 'kept' } = {}) {
        assertRoomMlsStateResult(result);
        if (result.outcome !== 'refused') throw new TypeError('[RoomActor] membership retirement requires a refusal');
        if (this.#retirement?.lease.tenure === lease.tenure) {
            if (this.#retirement.kind === 'reset') {
                this.#retirement.kind = 'membership';
                this.#retirement.result = result;
                this.#settleAdmissions(this.#retirement.error, result);
                this.#settleHandoffs(this.#retirement.error, result);
                const pending = [...this.flags.join, ...this.flags.catchUp].filter(request => request.resolve !== null);
                for (const request of pending) this.#refuseRetiredRequest(request);
                for (const op of this.#ops.values()) {
                    op.superseded = true;
                    op.refusal = result;
                }
                this.op = null;
                this.leafOp = null;
                this.flags = { resetTarget: null, resume: false, join: [], catchUp: [], reevaluate: false, leafRemoval: false, captured: null };
                const previousPhase = this.phase;
                this.phase = 'Unjoined';
                this.localStateLost = false;
                this.#emitRoomLeft('removed', 'membership retired', previousPhase, result.code);
            }
            if (this.#retirement.state === 'failed' || this.#retirement.state === 'waiting') this.#rearmRetirement();
            return this.#retirement.settled;
        }
        if (lease.actor !== this || !this.admitsTenure(lease.tenure)) {
            throw new TypeError('[RoomActor] membership retirement requires the admitted room tenure');
        }
        const operations = [...this.#ops.values()];
        const owners = [...this.#owners];
        const pending = [...this.flags.join, ...this.flags.catchUp].filter(request => request.resolve !== null);
        for (const op of operations) {
            op.superseded = true;
            op.refusal = result;
        }
        this.op = null;
        this.leafOp = null;
        this.flags = { resetTarget: null, resume: false, join: [], catchUp: [], reevaluate: false, leafRemoval: false, captured: null };
        const previousPhase = this.phase;
        this.phase = 'Unjoined';
        this.verified = false;
        this.localStateLost = false;
        this.tenure = Object.freeze({});
        const retirement = this.#createRetirement({ lease, kind: 'membership', operations, owners, pending, result, nativeState });
        try {
            this.#emitRoomLeft('removed', 'membership retired', previousPhase, result.code);
        } catch (error) {
            retirement.fenceFailures.push(error);
        }
        return retirement.settled;
    }

    #refuseRetiredRequest(request, type = 'join') {
        if ((this.#retirement?.state === 'failed' || this.#retirement?.state === 'waiting') && !this.#rearmRetirement()) {
            request.reject(this.#retirement.error);
            return true;
        }
        const retirement = this.#retirement;
        if (!retirement || retirement.state === 'disposed') return false;
        if (retirement.owners.includes(request.options.operationOwner)) this.#resolveRequest(request, retirement.result);
        else this.#handoffs.push({ type, request });
        return true;
    }

    #createRetirement({ lease, kind, operations, owners, pending = [], result = null, nativeState, ownMailbox = null, settleWaiters = true }) {
        if (!NATIVE_STATE_DISPOSITIONS.includes(nativeState)) throw new TypeError('[RoomActor] retirement requires a native state disposition');
        const retirement = { lease, kind, nativeState, ownMailbox, waiting: false, state: 'pending', error: null, owners, requests: [], result, fenceFailures: [], rootFailures: [], settled: null, turnDisposition: null, rootSettlement: null };
        this.#retirement = retirement;
        for (const kind of ['join', 'catchUp']) {
            this.flags[kind] = this.flags[kind].filter(request => {
                if (request.resolve === null || owners.includes(request.options.operationOwner)) return true;
                this.#handoffs.push({ type: kind, request });
                return false;
            });
        }
        let fencedWork = [];
        try {
            fencedWork = this.effects.fence(lease);
        } catch (error) {
            retirement.fenceFailures.push(error);
        }
        for (const request of pending) {
            if (kind === 'membership') this.#resolveRequest(request, result);
            else this.#refuseRetiredRequest(request);
        }
        for (const op of operations) {
            if (op.error) continue;
            op.waiters = op.waiters.filter(request => {
                if (owners.includes(request.options.operationOwner) || kind === 'membership') this.#resolveRequest(request, retirement.result);
                else this.#handoffs.push({ type: op.kind, request });
                return false;
            });
        }
        if (kind === 'membership' && settleWaiters) {
            this.#settleAdmissions(null, result);
            this.#settleHandoffs(null, result);
        }
        retirement.turnDisposition = Promise.resolve().then(() => this.effects.settleTurns(lease)).then(
            disposition => disposition?.outcome === 'pending' ? { state: 'pending', error: disposition.error } : { state: 'settled', error: null },
            error => ({ state: 'failed', error })
        );
        retirement.settled = Promise.resolve().then(async () => {
            retirement.rootSettlement = Promise.allSettled([
                ...operations.map(op => op.settled),
                ...owners.map(owner => owner.rawSettlement),
                ...fencedWork
            ]);
            const turnDisposition = await retirement.turnDisposition;
            const settlements = await retirement.rootSettlement;
            retirement.rootFailures = [...new Set([
                ...settlements.filter(settlement => settlement.status === 'rejected').map(settlement => settlement.reason),
                ...operations.filter(op => op.error && !this.isRequestRefusal(op.error)).map(op => op.error),
                ...owners.flatMap(owner => owner.rawFailures).filter(error => !this.isRequestRefusal(error))
            ])];
            const failures = [...retirement.fenceFailures];
            if (turnDisposition.state === 'failed') failures.push(turnDisposition.error);
            if (turnDisposition.state === 'pending' && retirement.kind === 'reset') failures.push(turnDisposition.error);
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw new AggregateError(failures, '[RoomActor] retirement work failed');
            if (turnDisposition.state === 'pending') { retirement.waiting = true; return null; }
            return nativeState === 'retired' ? await this.effects.retire(lease) : nativeState === 'detached' ? await this.effects.detach(lease, retirement.ownMailbox) : null;
        });
        retirement.settled.then(() => {
            if (retirement.waiting) { retirement.state = 'waiting'; this.logger.debug?.('[RoomActor] membership retirement waits for the authority outcome', { roomIncarnationId: this.scope?.roomIncarnationId ?? null }); return; }
            retirement.state = 'disposed';
            this.#settleAdmissions();
            this.#settleHandoffs();
            for (const request of retirement.requests) this.#resolveRequest(request, retirement.result);
            retirement.requests = [];
            if (this.#retirement === retirement) this.post({ type: 'ResetGateOpened' });
        }, error => {
            retirement.state = 'failed';
            retirement.error = error;
            this.#failedRetirements.push(retirement);
            this.#settleAdmissions(error);
            this.#settleHandoffs(error);
            for (const request of retirement.requests) request.reject(error);
            retirement.requests = [];
            this.lastError = error;
            if (retirement.kind === 'membership') {
                this.logger[workerLossLogLevel(error)]?.('[RoomActor] membership retirement failed', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, ...errorFields(error) });
            }
        });
        return retirement;
    }

    observeSnapshot(authorityScope) {
        if (!this.scope) return 'current';
        const snapshotRevision = revision(authorityScope.serverAuthorityRevision);
        const scopeRevision = revision(this.scope.serverAuthorityRevision);
        if (snapshotRevision < scopeRevision) return 'historical';
        if (authorityScope.roomIncarnationId !== this.scope.roomIncarnationId && snapshotRevision === scopeRevision) return 'historical';
        return 'current';
    }

    acceptsIncarnation(roomIncarnationId) {
        return this.scope === null || this.scope.roomIncarnationId === roomIncarnationId;
    }

    assertActive() {
        if (this.#destroyed) throw this.#destroyed;
    }

    isRetirement(error) {
        return this.#destroyed !== null && error === this.#destroyed;
    }

    recordRequestRefusal(lease, error, result) {
        if (lease.actor !== this) throw new TypeError('[RoomActor] request refusal requires its admitted actor');
        this.#requestRefusals.set(error, Object.freeze({ tenure: lease.tenure, result }));
    }

    isRequestRefusal(error) {
        return this.#requestRefusals.has(error);
    }

    recordRequestCancellation(lease, error) {
        if (lease.actor !== this) throw new TypeError('[RoomActor] request cancellation requires its admitted actor');
        this.#requestCancellations.add(error);
    }

    isRequestDisposition(error) {
        return this.isRequestRefusal(error) || this.#requestCancellations.has(error);
    }

    destroy(error) {
        if (this.#sessionRetirement) return this.#sessionRetirement.settled;
        this.#destroyed = error;
        const result = roomMlsStateRefused('E2EE_ROOM_AUTHORITY_RETIRED');
        const operations = [...this.#ops.values()];
        const owners = [...this.#owners];
        const obligations = [...new Set([this.#retirement, ...this.#failedRetirements].filter(Boolean))];
        const retirement = { kind: 'session', tenure: this.tenure, result, state: 'pending', error: null, settled: null };
        this.#sessionRetirement = retirement;
        this.#settleAdmissions(null, result);
        for (const { request } of this.#handoffs.splice(0)) request.resolve(result);
        const pending = [...this.flags.join, ...this.flags.catchUp, ...this.#queue.flatMap(event => event.request ? [event.request] : [])];
        this.#queue = [];
        for (const op of operations) {
            const retained = [];
            for (const request of op.waiters) {
                if (request.options.reason === 'media' && typeof request.options.onRetired === 'function') retained.push(request);
                else pending.push(request);
            }
            op.waiters = retained;
        }
        const fenceFailures = [];
        let fencedWork = [];
        if (this.#admittedLease) {
            try {
                fencedWork = this.effects.fence(this.#admittedLease);
            } catch (failure) {
                fenceFailures.push(failure);
            }
        }
        this.flags = { resetTarget: null, resume: false, join: [], catchUp: [], reevaluate: false, leafRemoval: false, captured: null };
        this.op = null;
        this.leafOp = null;
        for (const request of pending) request.resolve?.(result);
        retirement.settled = Promise.allSettled([
            ...operations.map(op => op.settled),
            ...owners.map(owner => owner.rawSettlement),
            ...obligations.map(obligation => obligation.settled),
            ...(this.#authorityReconciliation ? [this.#authorityReconciliation.settled] : []),
            ...fencedWork
        ]).then(outcomes => {
            const failures = [...new Set([
                ...fenceFailures,
                ...outcomes.filter(outcome => outcome.status === 'rejected' && !this.isRequestDisposition(outcome.reason)).map(outcome => outcome.reason),
                ...operations.filter(op => op.error && !this.isRetirement(op.error) && !this.isRequestDisposition(op.error)).map(op => op.error),
                ...owners.flatMap(owner => owner.rawFailures).filter(failure => !this.isRetirement(failure) && !this.isRequestDisposition(failure))
            ])];
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, '[RoomActor] session retirement work failed');
            retirement.state = 'disposed';
            return result;
        });
        retirement.settled.catch(failure => {
            retirement.state = 'failed';
            retirement.error = failure;
        });
        return retirement.settled;
    }

    #handle(event) {
        if (this.#authorityReconciliation && ['JoinRequested', 'CatchUpRequested'].includes(event.type)) {
            if (this.#authorityReconciliation.error) event.request.reject(this.#authorityReconciliation.error);
            else this.#resolveRequest(event.request, roomMlsStateRefused('E2EE_ROOM_AUTHORITY_RETIRED'));
            return;
        }
        switch (event.type) {
            case 'Head': return this.#onHead(event.head);
            case 'JoinRequested': return this.#onJoinRequested(event.request);
            case 'CatchUpRequested':
                if (!this.#refuseRetiredRequest(event.request, 'catchUp')) this.#queueRequest('catchUp', event.request);
                return;
            case 'ResetGateOpened': this.#rearmRetirement(); return this.#recoverFailedRetirement();
            case 'EpochApplied': return this.#onEpochApplied(event);
            case 'LocalLeafRemoved': this.retireMembership(this.captureRetirementLease(), roomMlsStateRefused('CONVERSATION_ACCESS_DENIED'), { nativeState: 'retired' }); return;
            case 'AccessLost': this.retireMembership(this.captureRetirementLease()); return;
            case 'LocalStateReset': return this.#leave('reset', 'local room state reset');
            case 'IncarnationObserved':
                this.logger.debug?.('[RoomActor] turn named another incarnation', {
                    observedRoomIncarnationId: event.roomIncarnationId, roomIncarnationId: this.scope?.roomIncarnationId ?? null
                });
                this.#logResume('incarnation-observed');
                this.flags.resume = true;
                return;
            case 'ScopeRequired':
                if (this.scope) return;
                this.#logResume('scope-required');
                this.flags.resume = true;
                return;
            case 'ConnectionChanged': return this.#onConnectionChanged(event);
            case 'OpSettled': return this.#onOpSettled(event);
            case 'LeafRemovalRequired': this.flags.leafRemoval = true; return;
            case 'LocalStateResyncRequested':
                if (this.#retirement?.state === 'failed' || this.#retirement?.state === 'waiting') { this.#rearmRetirement(); return this.#recoverFailedRetirement(); }
                this.logger.debug?.('[RoomActor] local state resync requested', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, phase: this.phase });
                this.flags.resetTarget ??= { scope: this.scope, localStateLost: true, source: 'listed' };
                return;
            default: throw new TypeError(`[RoomActor] unhandled event ${event.type}`);
        }
    }

    #logReset(target, source) {
        this.logger.debug?.('[RoomActor] reset', {
            source, phase: this.phase,
            targetRoomIncarnationId: target.roomIncarnationId, targetScopeRevision: target.serverAuthorityRevision,
            roomIncarnationId: this.scope?.roomIncarnationId ?? null, scopeRevision: this.scope?.serverAuthorityRevision ?? null
        });
    }

    #logResume(reason) {
        this.logger.debug?.('[RoomActor] resume', {
            reason, phase: this.phase,
            roomIncarnationId: this.scope?.roomIncarnationId ?? null, scopeRevision: this.scope?.serverAuthorityRevision ?? null
        });
    }

    #adopt(scope, source) {
        this.scope = freezeScope(scope);
        this.logger.debug?.('[RoomActor] head applied', {
            source, phase: this.phase, roomIncarnationId: this.scope.roomIncarnationId, scopeRevision: this.scope.serverAuthorityRevision
        });
    }

    #needsCatchUp(group) {
        if (!group) return false;
        const applied = this.effects.appliedEpoch(this.roomId);
        if (!applied) return true;
        return applied.mlsGroupId !== group.mlsGroupId || applied.epoch < group.epoch;
    }

    #armCatchUp(reason, group) {
        const armed = this.flags.catchUp.find(request => request.resolve === null);
        if (armed) armed.target = group;
        else this.flags.catchUp.push({ options: { reason }, target: group, resolve: null, reject: null });
    }

    #onHead(head) {
        if (this.op) this.flags.reevaluate = true;
        const scope = { roomIncarnationId: head.roomIncarnationId, serverAuthorityRevision: head.serverAuthorityRevision };
        const group = head.roomMlsGroupId === null ? null : { mlsGroupId: head.roomMlsGroupId, epoch: head.roomMlsEpoch };
        const disposition = classifyRoomAuthorityScope(this.scope, scope);
        if (disposition === 'historical') {
            this.logger.debug?.('[RoomActor] head duplicate', {
                roomIncarnationId: scope.roomIncarnationId, scopeRevision: scope.serverAuthorityRevision,
                currentRoomIncarnationId: this.scope.roomIncarnationId, currentScopeRevision: this.scope.serverAuthorityRevision
            });
            return;
        }
        if (this.flags.captured) {
            this.flags.captured = null;
            this.#logResume('captured-head');
            this.flags.resume = true;
        }
        if (disposition === 'reset') {
            if (this.phase === 'Unjoined') {
                this.#adopt(scope, 'head-reset-unjoined');
                return;
            }
            this.#logReset(scope, 'head');
            this.flags.resetTarget = { scope: freezeScope(scope), localStateLost: false, source: 'head' };
            return;
        }
        if (disposition === 'gap' && this.phase !== 'Unjoined') {
            if (this.phase === 'Resetting') {
                this.flags.reevaluate = true;
            } else {
                this.logger.debug?.('[RoomActor] gap', {
                    roomIncarnationId: scope.roomIncarnationId, scopeRevision: scope.serverAuthorityRevision,
                    currentScopeRevision: this.scope.serverAuthorityRevision
                });
                this.#logResume('gap');
                this.flags.resume = true;
            }
            return;
        }
        this.#adopt(scope, `head-${disposition}`);
        if (this.phase === 'Joined' && this.#needsCatchUp(group)) this.#armCatchUp('room-authority-head', group);
    }

    #onResumeRead(snapshot) {
        const disposition = classifyRoomAuthorityScope(this.scope, snapshot.authorityScope);
        if (disposition === 'historical') {
            const current = snapshot.authorityScope.roomIncarnationId === this.scope.roomIncarnationId
                && snapshot.authorityScope.serverAuthorityRevision === this.scope.serverAuthorityRevision;
            this.logger.debug?.(`[RoomActor] resume snapshot ${current ? 'current' : 'historical'}`, { roomIncarnationId: this.scope.roomIncarnationId, snapshot: snapshot.authorityScope, current: this.scope });
        } else if (disposition === 'reset' && this.phase !== 'Unjoined') {
            this.#logReset(snapshot.authorityScope, 'resume');
            this.flags.resetTarget = { scope: freezeScope(snapshot.authorityScope), localStateLost: false, source: 'resume' };
            return;
        } else {
            this.flags.captured = null;
            this.#adopt(snapshot.authorityScope, `resume-${disposition}`);
        }
        if (this.phase !== 'Joined') return;
        if (snapshot.group && snapshot.requesterMembership === null) {
            this.logger.debug?.('[RoomActor] resume found no local leaf', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope });
            this.flags.resetTarget = { scope: this.scope, localStateLost: true, source: 'resume-no-leaf',
                ownMailbox: { mlsGroupId: snapshot.group.mlsGroupId, throughEpoch: snapshot.group.epoch - 1 } };
            return;
        }
        if (this.#needsCatchUp(snapshot.group)) this.#armCatchUp('room-authority-resume', snapshot.group);
    }

    #adoptsJoin(op, options) {
        if (op?.kind !== 'join') return false;
        const running = op.input.options;
        const strict = running.some(requested => requested.allowStaleLocalEpoch !== true);
        const connectionLease = running.find(requested => requested.connectionLease)?.connectionLease ?? null;
        return (strict || options.allowStaleLocalEpoch === true)
            && (options.reason !== 'media' || running.some(requested => requested.reason === 'media'))
            && (options.connectionLease ?? null) === connectionLease;
    }

    #onJoinRequested(request) {
        if (this.#refuseRetiredRequest(request)) return;
        if (this.#adoptsJoin(this.op, request.options)) {
            this.op.waiters.push(request);
            return;
        }
        const idle = !this.op && !this.flags.resetTarget && !this.flags.resume
            && this.flags.join.length === 0 && this.flags.catchUp.length === 0;
        if (idle && this.phase === 'Joined' && !this.localStateLost && request.options.reason !== 'media'
            && (this.verified || request.options.allowStaleLocalEpoch === true)) {
            const group = this.effects.cachedGroup(this.roomId);
            if (group) {
                this.#resolveRequest(request, roomMlsStateAvailable(group));
                return;
            }
        }
        this.#queueRequest('join', request);
    }

    #queueRequest(kind, request) {
        if (request.options.connectionLease && this.#admittedLease?.tenure !== this.tenure) {
            this.#admittedLease = this.effects.capture(request.options.connectionLease);
        }
        this.flags[kind].push(request);
    }

    #onEpochApplied(event) {
        if (this.#retirement && this.#retirement.state !== 'disposed') return;
        if (this.phase === 'Unjoined') this.phase = 'Joined';
        if (this.flags.captured) {
            this.flags.captured = null;
            this.#logResume('captured-epoch');
            this.flags.resume = true;
        }
        this.effects.emit('RoomEpochChanged', Object.freeze({
            roomId: this.roomId,
            roomIncarnationId: event.roomIncarnationId,
            mlsGroupId: event.mlsGroupId,
            epoch: event.epoch,
            mediaEpoch: event.mediaEpoch
        }), event.recipients);
    }

    #onConnectionChanged({ connectionGeneration, ready }) {
        if (connectionGeneration !== this.connection.generation) {
            this.connection.generation = connectionGeneration;
            this.connection.awaitingReady = true;
            const op = this.op;
            if (op && op.kind !== 'reset') {
                this.logger.debug?.('[RoomActor] op superseded by connection change', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId: op.opId, kind: op.kind });
                op.superseded = true;
                if (op.waiters.length) {
                    this.flags[op.kind].push(...op.waiters.filter(request => !request.options.connectionLease));
                    op.waiters = op.waiters.filter(request => request.options.connectionLease);
                }
                this.op = null;
                this.flags.reevaluate = false;
                if (this.phase === 'Joining' && op.fromPhase === 'Unjoined') {
                    const previousPhase = this.phase;
                    this.phase = 'Unjoined';
                    this.#emitRoomLeft('join-failed', 'join-failed', previousPhase, null);
                }
            }
            for (const kind of ['join', 'catchUp']) {
                this.flags[kind] = this.flags[kind].filter(request => {
                    const lease = request.options.connectionLease;
                    if (!lease?.retired) return true;
                    try { lease.commit('queued room request retirement', () => {}); } catch (error) { request.reject(error); }
                    return false;
                });
            }
            this.#dropLeafOp('connection change');
        }
        if (ready && this.connection.awaitingReady) {
            this.connection.awaitingReady = false;
            if (this.#authorityReconciliation?.state === 'failed') this.#authorityReconciliation = null;
            this.reconcileAuthorityTurns(true);
            this.#rearmRetirement();
            if (this.phase === 'Joined' || this.phase === 'Joining') {
                this.#logResume('connection-changed');
                this.flags.resume = true;
            }
        }
    }

    #dropArmedCatchUps() {
        this.flags.catchUp = this.flags.catchUp.filter(request => request.resolve !== null);
    }

    #leave(cause, reason) {
        const previousPhase = this.phase;
        const superseded = this.op?.waiters ?? [];
        const supersededKind = this.op?.kind ?? null;
        if (this.op) {
            this.op.superseded = true;
            this.op.waiters = [];
            this.op = null;
        }
        this.#dropArmedCatchUps();
        this.flags.resetTarget = null;
        this.flags.resume = false;
        this.flags.reevaluate = false;
        this.flags.captured = null;
        this.phase = 'Unjoined';
        this.verified = false;
        this.tenure = Object.freeze({});
        if (cause === 'removed') this.localStateLost = false;
        if (superseded.length && cause === 'reset') {
            this.flags[supersededKind].push(...superseded);
        }
        if (previousPhase !== 'Unjoined') this.#emitRoomLeft(cause, reason, previousPhase, null);
    }

    #emitRoomLeft(cause, reason, previousPhase, refusalCode) {
        if ((cause === 'removed') !== (refusalCode !== null) || (refusalCode !== null && !isRoomMlsStateRefusalCode(refusalCode))) throw new TypeError('Invalid RoomLeft refusal');
        if (!ROOM_LEFT_CAUSES.includes(cause)) throw new TypeError(`[RoomActor] unknown RoomLeft cause ${cause}`);
        this.logger.debug?.('[RoomActor] left', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, cause, reason, previousPhase, refusalCode });
        this.effects.emit('RoomLeft', Object.freeze({
            roomId: this.roomId,
            roomIncarnationId: this.scope?.roomIncarnationId ?? null,
            cause, refusalCode
        }), null);
    }

    #schedule() {
        if (this.#destroyed || (this.#retirement && this.#retirement.state !== 'disposed')) return;
        if (this.#authorityReconciliation) return;
        if (this.flags.resetTarget && this.#drainResetTarget() !== 'refused') return;
        this.#scheduleLeafRemoval();
        if (this.op || this.connection.awaitingReady) return;
        this.flags.catchUp = this.flags.catchUp.filter(request => request.resolve !== null || this.#needsCatchUp(request.target));
        if (this.flags.resume) {
            this.flags.resume = false;
            this.#startOp('resume', {}, []);
            return;
        }
        if (!this.flags.captured && (this.flags.join.length || this.flags.catchUp.length)) {
            if (!this.scope) {
                this.#logResume('first-join');
                this.#startOp('resume', {}, []);
                return;
            }
            const kind = this.flags.join.length ? 'join' : 'catchUp';
            if (kind === 'catchUp' && this.phase === 'Unjoined' && this.localStateLost) {
                this.#settleCatchUpsOwedResync();
                return;
            }
            const connectionLease = this.flags[kind][0].options.connectionLease ?? null;
            const requests = this.flags[kind].filter(request => (request.options.connectionLease ?? null) === connectionLease);
            this.flags[kind] = this.flags[kind].filter(request => (request.options.connectionLease ?? null) !== connectionLease);
            const options = requests.map(request => request.options);
            this.#startOp(kind, kind === 'join' ? { options, localStateLost: this.localStateLost } : { options }, requests.filter(request => request.resolve !== null));
        }
    }

    #rearmRetirement() {
        const previous = this.#retirement;
        if (!previous || previous.kind === 'reset' || (previous.state !== 'failed' && previous.state !== 'waiting')) return false;
        this.#createRetirement({ lease: previous.lease, kind: previous.kind, operations: [], owners: [], result: previous.result,
            nativeState: previous.nativeState, ownMailbox: previous.ownMailbox, settleWaiters: false });
        return true;
    }

    #recoverFailedRetirement() {
        const failed = this.#retirement;
        if (failed?.state !== 'failed' || failed.kind !== 'reset') return;
        if (this.effects.resetGate({ serverProfileId: this.serverProfileId, roomId: this.roomId, source: 'listed' }) !== 'admit') return;
        this.reconcileAuthorityTurns();
        const retirement = this.#createRetirement({ lease: failed.lease, kind: 'reset', operations: [], owners: [], result: failed.result, nativeState: failed.nativeState, ownMailbox: failed.ownMailbox });
        this.phase = 'Resetting';
        const op = this.#startOp('reset', { scope: this.scope, localStateLost: true, retirement: retirement.settled, retiringLease: failed.lease }, []);
        this.effects.emit('RoomResetStarted', Object.freeze({ roomId: this.roomId, roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope, settled: op.settled }), null);
    }

    #drainResetTarget() {
        if (this.op?.kind === 'reset') return 'waiting';
        const target = this.flags.resetTarget;
        let decision;
        try {
            decision = this.effects.resetGate({ serverProfileId: this.serverProfileId, roomId: this.roomId, source: target.source });
        } catch (error) {
            this.flags.resetTarget = null;
            this.lastError = error;
            this.logger.error?.('[RoomActor] reset refused by its gate', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, target: target.scope, ...errorFields(error) });
            if (target.source === 'join') {
                for (const request of this.flags.join.filter(isVoiceJoinRequest)) request.reject(error);
                this.flags.join = this.flags.join.filter(request => !isVoiceJoinRequest(request));
            }
            return 'refused';
        }
        if (decision === 'defer') {
            this.logger.debug?.('[RoomActor] reset deferred until the room gate opens', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, target: target.scope });
            return 'deferred';
        }
        if (decision !== 'admit') throw new TypeError(`[RoomActor] invalid reset gate decision ${String(decision)}`);
        const retiringLease = this.captureRetirementLease();
        const operations = [...this.#ops.values()];
        const owners = [...this.#owners];
        this.flags.resetTarget = null;
        this.flags.reevaluate = false;
        this.flags.resume = false;
        this.flags.captured = null;
        this.#dropArmedCatchUps();
        if (this.op) {
            this.logger.debug?.('[RoomActor] op superseded by reset', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId: this.op.opId, kind: this.op.kind });
            this.op.superseded = true;
            if (this.op.waiters.length) {
                this.flags[this.op.kind].push(...this.op.waiters);
                this.op.waiters = [];
            }
            this.op = null;
        }
        this.#dropLeafOp('reset');
        const pending = [];
        for (const kind of ['join', 'catchUp']) {
            this.flags[kind] = this.flags[kind].filter(request => {
                if (!owners.includes(request.options.operationOwner)) return true;
                pending.push(request);
                return false;
            });
        }
        this.phase = 'Resetting';
        this.verified = false;
        this.scope = target.scope;
        this.tenure = Object.freeze({});
        if (target.localStateLost !== true) this.localStateLost = false;
        const retirement = this.#createRetirement({ lease: retiringLease, kind: 'reset', operations, owners, pending, result: roomMlsStateRefused('E2EE_ROOM_AUTHORITY_RETIRED'), nativeState: 'detached', ownMailbox: target.ownMailbox ?? null });
        const op = this.#startOp('reset', { scope: target.scope, localStateLost: target.localStateLost, retirement: retirement.settled, retiringLease }, []);
        this.effects.emit('RoomResetStarted', Object.freeze({ roomId: this.roomId, roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope, settled: op.settled }), null);
        return 'started';
    }

    #settleCatchUpsOwedResync() {
        const waiters = this.flags.catchUp.filter(request => request.reject !== null);
        this.flags.catchUp = [];
        this.logger.debug?.('[RoomActor] catch-up waits on the local state resync; settled as local state lost', {
            roomIncarnationId: this.scope?.roomIncarnationId ?? null, waiters: waiters.length
        });
        const error = createLocalRoomMlsStateLostError({ roomId: this.roomId, mlsGroupId: null, reason: 'catch-up-owed-local-state-resync' });
        for (const waiter of waiters) waiter.reject(error);
    }

    #startOp(kind, input, waiters) {
        if (this.#retirement?.state === 'disposed') this.#retirement = null;
        const opId = this.#opSequence + 1;
        this.#opSequence = opId;
        const op = { opId, kind, input, waiters, fromPhase: this.phase, tenure: this.tenure, lease: null, superseded: false, settled: null };
        if ((kind === 'join' || kind === 'catchUp') && this.phase === 'Unjoined') this.phase = 'Joining';
        if (kind === 'resume') this.resumeCount += 1;
        this.op = op;
        this.#ops.set(opId, op);
        this.logger.debug?.('[RoomActor] op started', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, kind, phase: this.phase });
        let running;
        try {
            const connectionLease = input.options?.find(options => options.connectionLease)?.connectionLease
                ?? this.flags.join[0]?.options.connectionLease ?? this.flags.catchUp[0]?.options.connectionLease;
            op.lease = kind === 'reset' ? input.retiringLease : this.effects.capture(connectionLease);
            this.#admittedLease = op.lease;
            running = Promise.resolve(this.effects.run(kind, { roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope, ...input, lease: op.lease }));
        } catch (error) {
            running = Promise.reject(error);
        }
        op.settled = running.then(
            value => this.#settle(op, { ok: true, value, error: null }),
            error => this.#settle(op, { ok: false, value: null, error })
        );
        return op;
    }

    #settle(op, outcome) {
        op.error = outcome.error;
        if (outcome.ok && op.refusal && outcome.value?.outcome !== 'refused') outcome = { ...outcome, value: op.refusal };
        if (this.#destroyed && outcome.ok) outcome = { ok: false, value: null, error: this.#destroyed };
        try {
            this.post({ type: 'OpSettled', opId: op.opId, ...outcome });
        } catch (error) {
            this.logger[workerLossLogLevel(error)]?.('[RoomActor] op settlement handling failed', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId: op.opId, kind: op.kind, ...errorFields(error) });
            outcome = { ok: false, value: null, error };
        } finally {
            this.#ops.delete(op.opId);
            for (const waiter of op.waiters) {
                if (outcome.ok) this.#resolveRequest(waiter, outcome.value);
                else waiter.reject(outcome.error);
            }
        }
    }

    #logOpFailure(op, error, superseded) {
        const fields = { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId: op.opId, kind: op.kind, phase: this.phase, ...errorFields(error) };
        const unverifiedUserRoot = isUnverifiedUserRootChangeError(error);
        const identityReplacementPending = error?.code === ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE;
        const resyncLost = op.kind === 'join' && error?.code === ROOM_MLS_LOCAL_STATE_LOST_CODE && op.input.localStateLost === true;
        if (superseded || unverifiedUserRoot || identityReplacementPending || (op.waiters.length > 0 && !resyncLost)) {
            this.logger.debug?.('[RoomActor] op failed', { ...fields, superseded, unverifiedUserRoot, identityReplacementPending });
        } else if (op.lease !== null && this.effects.isOwnedConnectionCancellation(error, op.lease)) {
            this.logger.debug?.('[RoomActor] op failed', { ...fields, connectionCancelled: true });
        } else {
            const level = op.kind === 'catchUp' && isExpectedRoomCatchUpFailure(error) ? 'debug' : workerLossLogLevel(error);
            this.logger[level]?.('[RoomActor] op failed', fields);
        }
    }

    #scheduleLeafRemoval() {
        if (!this.flags.leafRemoval || this.leafOp || this.phase === 'Resetting' || this.connection.awaitingReady) return;
        if (!this.effects.leafRemovalReady()) {
            this.logger.debug?.('[RoomActor] leaf removal waits for device identity', { roomId: this.roomId });
            return;
        }
        if (this.#retirement?.state === 'disposed') this.#retirement = null;
        this.flags.leafRemoval = false;
        const opId = this.#opSequence + 1;
        this.#opSequence = opId;
        const op = { opId, kind: 'leafRemoval', input: {}, waiters: [], fromPhase: this.phase, superseded: false, settled: null };
        this.leafOp = op;
        this.#ops.set(opId, op);
        this.logger.debug?.('[RoomActor] op started', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, kind: op.kind, phase: this.phase });
        let running;
        try {
            op.lease = this.effects.capture();
            op.tenure = op.lease.tenure;
            this.#admittedLease = op.lease;
            running = Promise.resolve(this.effects.leafRemoval(op.lease));
        } catch (error) {
            running = Promise.reject(error);
        }
        op.settled = running.then(
            value => this.#settle(op, { ok: true, value, error: null }),
            error => this.#settle(op, { ok: false, value: null, error })
        );
    }

    #dropLeafOp(reason) {
        if (!this.leafOp) return;
        this.logger.debug?.('[RoomActor] op superseded', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId: this.leafOp.opId, kind: this.leafOp.kind, reason });
        this.leafOp.superseded = true;
        this.leafOp = null;
        this.flags.leafRemoval = true;
    }

    #onLeafRemovalSettled({ opId, ok, value, error }) {
        const fields = { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, kind: 'leafRemoval', outcome: ok ? value.outcome : null, removedCount: ok ? value.removedCount : null, satisfiedCount: ok ? value.satisfiedCount : null, ...(ok ? { code: value.code, error: value.error } : errorFields(error)) };
        if (this.leafOp?.opId !== opId) {
            this.logger.debug?.('[RoomActor] stale op settled', fields);
            return;
        }
        this.leafOp = null;
        if (!ok || value.outcome === 'failed') this.logger[workerLossLogLevel(ok ? value : error)]?.('[RoomActor] leaf removal failed', fields);
        else this.logger.debug?.('[RoomActor] leaf removal settled', fields);
        if (ok && ['page-changed', 'parked'].includes(value.outcome)) this.flags.leafRemoval = true;
    }

    #onOpSettled({ opId, ok, value, error }) {
        const op = this.#ops.get(opId);
        if (op?.kind === 'leafRemoval') return this.#onLeafRemovalSettled({ opId, ok, value, error });
        if (!op || this.op?.opId !== opId) {
            this.logger.debug?.('[RoomActor] stale op settled', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, kind: op?.kind ?? null, ok, code: error?.code ?? null });
            return;
        }
        this.op = null;
        if (ok && op.kind !== 'reset') {
            assertRoomMlsStateResult(value);
            if (value.outcome === 'refused') {
                this.lastError = null;
                this.logger.debug?.('[RoomActor] state refused', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, kind: op.kind, code: value.code });
                this.retireMembership(op.lease, value);
                return;
            }
        }
        const attemptStale = !ok && error?.code === ROOM_MLS_ATTEMPT_STALE_CODE && (op.kind === 'join' || op.kind === 'catchUp');
        const awaitsHeadError = !ok && (isRoomCaptureCancellation(error) || attemptStale);
        const pageChanged = !ok && (error?.code === ROOM_STATE_PAGE_CHANGED_CODE || awaitsHeadError);
        const superseded = this.flags.reevaluate || pageChanged;
        const awaitsHead = awaitsHeadError && !this.flags.reevaluate && op.kind !== 'reset' && op.kind !== 'resume';
        if (op.kind === 'reset') {
            this.#settleReset(op, ok, error);
        } else if (op.kind === 'resume') {
            this.#settleResume(op, ok, value, error, superseded);
        } else if (ok) {
            this.phase = 'Joined';
            this.lastError = null;
            if (op.kind === 'join') this.localStateLost = false;
            this.verified = op.kind === 'catchUp' || op.input.options.every(options => options.allowStaleLocalEpoch !== true);
            this.logger.debug?.('[RoomActor] op settled', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, kind: op.kind, phase: this.phase });
        } else if (op.kind === 'catchUp' && error?.code === ROOM_MLS_LOCAL_STATE_LOST_CODE) {
            this.lastError = error;
            this.phase = op.fromPhase;
            this.logger.debug?.('[RoomActor] catch-up found the local state lost; resync', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, scope: this.scope });
            this.flags.resetTarget ??= { scope: this.scope, localStateLost: true, source: 'catch-up' };
        } else if (op.kind === 'join' && error?.code === ROOM_MLS_LOCAL_STATE_LOST_CODE && op.input.localStateLost !== true) {
            this.lastError = error;
            this.phase = op.fromPhase;
            this.logger.debug?.('[RoomActor] join found the local state lost; resync', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, scope: this.scope });
            this.flags.join.push(...op.waiters.filter(isVoiceJoinRequest));
            op.waiters = op.waiters.filter(request => !isVoiceJoinRequest(request));
            this.flags.resetTarget ??= { scope: this.scope, localStateLost: true, source: 'join' };
        } else {
            this.lastError = error;
            this.#logOpFailure(op, error, superseded);
            if (op.kind === 'join' && op.lease !== null && this.effects.isOwnedConnectionCancellation(error, op.lease)) {
                this.flags.join.push(...op.waiters.filter(request => !request.options.connectionLease));
                op.waiters = op.waiters.filter(request => request.options.connectionLease);
                this.connection.awaitingReady = true;
            }
            if (pageChanged) {
                this.flags[op.kind].push(...op.waiters);
                op.waiters = [];
                this.phase = op.fromPhase;
                if (awaitsHead) {
                    this.flags.captured = this.scope;
                    this.logger.debug?.('[RoomActor] captured op awaits its head', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, opId, kind: op.kind, scope: this.scope });
                }
            } else if (op.fromPhase === 'Unjoined' && this.phase === 'Joining') {
                const previousPhase = this.phase;
                this.phase = 'Unjoined';
                this.#emitRoomLeft('join-failed', 'join-failed', previousPhase, null);
            } else {
                this.phase = op.fromPhase;
            }
        }
        if (!awaitsHead && (pageChanged || (superseded && (this.phase === 'Joined' || this.phase === 'Joining')))) {
            this.#logResume(awaitsHeadError ? 'captured' : pageChanged ? 'page-changed' : 'reevaluate');
            this.flags.resume = true;
        }
        this.flags.reevaluate = false;
    }

    #settleReset(op, ok, error) {
        const previousPhase = this.phase;
        this.phase = 'Unjoined';
        this.verified = false;
        if (ok) {
            this.lastError = null;
            if (op.input.localStateLost) this.localStateLost = true;
            this.logger.debug?.('[RoomActor] reset settled', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope, localStateLost: op.input.localStateLost });
            this.effects.emit(op.input.localStateLost ? 'RoomLocalStateLost' : 'RoomReset', Object.freeze({ roomId: this.roomId, roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope }), null);
        } else {
            this.lastError = error;
            this.logger[workerLossLogLevel(error)]?.('[RoomActor] reset failed', { roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope, ...errorFields(error) });
            this.effects.emit('RoomResetFailed', Object.freeze({ roomId: this.roomId, roomIncarnationId: this.scope?.roomIncarnationId ?? null, scope: this.scope, error }), null);
        }
        const cause = ok && op.input.localStateLost ? 'resync' : 'reset';
        this.#emitRoomLeft(cause, cause, previousPhase, null);
    }

    #settleResume(op, ok, value, error, superseded) {
        if (ok) {
            this.#onResumeRead(value.value);
            return;
        }
        this.lastError = error;
        const pending = this.scope ? [] : [...this.flags.join, ...this.flags.catchUp].filter(request => request.reject !== null);
        if (!this.scope) {
            this.flags.join = [];
            this.flags.catchUp = [];
        }
        this.#logOpFailure(op, error, superseded || pending.length > 0);
        for (const request of pending) request.reject(error);
    }
}

export class RoomActorRegistry {
    #actors = new Map();
    #listeners = new Map();
    #clearSettlement = null;
    #clearPublications = null;

    constructor({ logger, createEffects, getConnection }) {
        this.logger = logger;
        this.createEffects = createEffects;
        this.getConnection = getConnection;
    }

    static key(serverProfileId, roomId) {
        return JSON.stringify([serverProfileId, roomId]);
    }

    actor(serverProfileId, roomId) {
        const key = RoomActorRegistry.key(serverProfileId, roomId);
        let actor = this.#actors.get(key);
        if (!actor) {
            actor = new RoomActor({
                serverProfileId,
                roomId,
                effects: this.createEffects({ serverProfileId, roomId }),
                logger: this.logger,
                connection: this.getConnection()
            });
            this.#actors.set(key, actor);
        }
        return actor;
    }

    existing(serverProfileId, roomId) {
        return this.#actors.get(RoomActorRegistry.key(serverProfileId, roomId)) ?? null;
    }

    actors() {
        return [...this.#actors.values()];
    }

    subscribe(roomId, listener) {
        if (!listener || typeof listener !== 'object' || Object.keys(listener).length !== ROOM_EVENT_LISTENER_FIELDS.length
            || ROOM_EVENT_LISTENER_FIELDS.some(name => typeof listener[name] !== 'function')) {
            throw new TypeError('[RoomActor] room event listener must provide exactly RoomEpochChanged and RoomLeft');
        }
        const listeners = this.#listeners.get(roomId) ?? new Map();
        if (listeners.has(listener)) throw new TypeError('[RoomActor] room event listener is already subscribed');
        listeners.set(listener, { deliveredEpochKey: null });
        this.#listeners.set(roomId, listeners);
        return () => {
            const current = this.#listeners.get(roomId);
            if (!current?.delete(listener)) return;
            if (current.size === 0) this.#listeners.delete(roomId);
        };
    }

    hasListeners(roomId) {
        return this.#listeners.has(roomId);
    }

    undeliveredListeners(roomId, epochKey) {
        return [...(this.#listeners.get(roomId) ?? [])]
            .filter(([, delivery]) => delivery.deliveredEpochKey !== epochKey)
            .map(([listener]) => listener);
    }

    deliver(roomId, eventName, event, recipients) {
        if (this.#clearPublications) {
            this.#clearPublications.push({ roomId, eventName, event, recipients });
            return;
        }
        const listeners = this.#listeners.get(roomId);
        if (!listeners) return;
        let targets;
        if (eventName === 'RoomEpochChanged') {
            const epochKey = JSON.stringify([event.roomIncarnationId, event.mlsGroupId, event.epoch]);
            targets = recipients.filter(listener => listeners.has(listener));
            for (const listener of targets) listeners.get(listener).deliveredEpochKey = epochKey;
            this.logger.debug?.('[RoomActor] room epoch changed', { roomIncarnationId: event.roomIncarnationId, epoch: event.epoch, listenerCount: targets.length });
        } else {
            for (const delivery of listeners.values()) delivery.deliveredEpochKey = null;
            targets = [...listeners.keys()];
        }
        const failures = [];
        for (const listener of targets) {
            try {
                listener[eventName](event);
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length) throw new AggregateError(failures, `[RoomActor] ${eventName} listener failed`);
    }

    clear(error, cause) {
        if (!['reset', 'removed', 'session-cleared'].includes(cause)) throw new TypeError(`[RoomActor] invalid registry clear cause ${String(cause)}`);
        const actors = [...this.#actors.values()];
        if (!actors.length && this.#clearSettlement) return this.#clearSettlement;
        const priorSettlement = this.#clearSettlement;
        const failures = [];
        const settlements = priorSettlement ? [priorSettlement] : [];
        const publications = [];
        this.#clearPublications = publications;
        for (const actor of actors) {
            const joined = actor.phase !== 'Unjoined';
            if (cause === 'removed') {
                try {
                    settlements.push(actor.retireMembership(actor.captureRetirementLease(), roomMlsStateRefused('E2EE_ROOM_AUTHORITY_RETIRED')));
                } catch (failure) {
                    failures.push(failure);
                }
            }
            settlements.push(actor.destroy(error));
            if (!joined || cause === 'removed') continue;
            try {
                this.deliver(actor.roomId, 'RoomLeft', Object.freeze({
                    roomId: actor.roomId,
                    roomIncarnationId: actor.scope?.roomIncarnationId ?? null,
                    cause, refusalCode: null
                }), null);
            } catch (listenerError) {
                failures.push(listenerError);
            }
        }
        this.#actors.clear();
        this.#clearPublications = null;
        const settlement = Promise.allSettled(settlements).then(outcomes => {
            failures.push(...outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason));
            const uniqueFailures = [...new Set(failures)];
            if (uniqueFailures.length === 1) throw uniqueFailures[0];
            if (uniqueFailures.length) throw new AggregateError(uniqueFailures, `[RoomActor] ${cause} retirement failed`);
            return Object.freeze({ outcome: 'retired' });
        });
        this.#clearSettlement = settlement;
        const release = () => {
            if (this.#clearSettlement === settlement) this.#clearSettlement = null;
        };
        settlement.then(release, release);
        for (const { roomId, eventName, event, recipients } of publications) {
            try {
                this.deliver(roomId, eventName, event, recipients);
            } catch (listenerError) {
                failures.push(listenerError);
            }
        }
        return settlement;
    }
}

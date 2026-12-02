import { markExpectedPrecondition } from '../../client-v2/shared/preconditionErrorCodes.js';
import { assertAuthorityTransitionResponse, assertAuthorityTransitionChanged, assertRoomAuthorityPrepareRefusal } from '../../../shared/roomAuthorityTransitionContract.mjs';
import { canonicalAuthorityJson } from '../../../shared/authorityValueContract.mjs';

const PREPARATIONS = Object.freeze({
    e2eePrepareCreateRoomConversationMls: ['room_enrollment', ['authorizationId']],
    e2eePrepareRoomConversationExternalJoin: ['room_enrollment', []],
    e2eePrepareRoomConversationPendingAddExternalJoin: ['room_pending_add', ['authorizationId']],
    e2eePrepareRoomConversationMemberRemove: ['room_member_remove', ['targetUserId']],
    e2eePrepareRoomConversationSelfUpdate: ['room_self_update', []],
    e2eePrepareRoomConversationDeviceRemove: ['room_device_remove', ['targetDeviceId']],
    e2eePrepareRoomConversationMemberSelfRemove: ['room_self_remove', []],
    e2eePrepareRoomConversationMemberSelfRemoveDrain: ['room_drain_remove', ['pendingSelfRemoveIds']],
    e2eePrepareIdentityReplacementRoomJoin: ['room_identity_replace_join', ['replacementId']],
    e2eePrepareIdentityReplacementRoomRemove: ['room_identity_replace_remove', ['replacementId']]
});

const TERMINAL_REFUSAL_CODES = Object.freeze(['E2EE_AUTHORITY_TRANSITION_CANCELLED', 'E2EE_AUTHORITY_TRANSITION_EXPIRED']);

export function isRoomAuthorityTerminalRefusalCode(code) {
    return TERMINAL_REFUSAL_CODES.includes(code);
}

export function roomAuthorityPreparation(event, data) {
    const definition = PREPARATIONS[event];
    if (!definition) return null;
    const [intentKind, fields] = definition;
    const target = Object.fromEntries(fields.map(field => [field, data[field]]));
    if (intentKind === 'room_enrollment') {
        target.authorizationId ??= null;
        target.localStateLost ??= false;
    }
    if (intentKind === 'room_drain_remove') target.pendingSelfRemoveIds = [...target.pendingSelfRemoveIds].sort();
    return { intentKind, target };
}

export class RoomAuthorityTurn {
    constructor({ manager, lease, owner, operationId, intentKind, target }) {
        this.manager = manager;
        this.lease = lease;
        this.owner = owner;
        this.operationId = operationId;
        this.intentKind = intentKind;
        this.target = Object.freeze(Object.fromEntries(Object.entries(target).map(([key, value]) => [
            key, Array.isArray(value) ? Object.freeze([...value]) : value
        ])));
        this.transition = null;
        this.waiter = null;
        this.nativeStarted = false;
        this.nativeInvocationCount = 0;
        this.rawTasks = new Set();
        this.failure = null;
        this.terminalRefusal = null;
        this.outcomeSettlement = null;
    }

    assertCurrent() {
        return this.manager._assertRoomOperationLease(this.lease);
    }

    error(code) {
        const error = new Error(`[MLSGroupManager] ${code}`);
        error.code = code;
        return error;
    }

    trackRequest(task) {
        const pending = Promise.resolve(task);
        this.rawTasks.add(pending);
        pending.then(() => this.rawTasks.delete(pending), () => this.rawTasks.delete(pending));
        return pending;
    }

    acceptResponse(response) {
        const transition = assertAuthorityTransitionResponse(response);
        if (transition.operationId !== this.operationId || transition.serverProfileId !== this.lease.serverProfileId) {
            throw this.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
        }
        const previous = this.transition;
        if (transition.state === 'not_found') {
            if (previous && previous.state !== 'not_found') throw this.error('E2EE_AUTHORITY_TRANSITION_UNRESOLVED');
            this.transition = transition;
            return transition;
        }
        if (transition.roomId !== this.lease.roomId || transition.intentKind !== this.intentKind ||
            (previous?.transitionId && transition.transitionId !== previous.transitionId)) {
            throw this.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
        }
        if (transition.executor && (transition.executor.deviceId !== this.lease.deviceId ||
            transition.executor.userId !== this.lease.userId)) {
            throw this.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
        }
        if (transition.preparation) {
            const request = transition.preparation.request;
            if (request.operationId !== this.operationId || request.transitionId !== transition.transitionId ||
                request.deviceId !== this.lease.deviceId || request.roomId !== this.lease.roomId ||
                request.serverProfileId !== this.lease.serverProfileId) {
                throw this.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
            }
            for (const [field, value] of Object.entries(this.target)) {
                if (this.intentKind === 'room_enrollment' && (transition.executionKind !== 'room_bootstrap' || field === 'localStateLost')) continue;
                if (canonicalAuthorityJson(request.subject[field]) !== canonicalAuthorityJson(value)) {
                    throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
                }
            }
        }
        if (transition.state === 'committed' && transition.preparedTarget === null &&
            !['room_enrollment_satisfied', 'room_device_remove_satisfied', 'room_drain_remove_satisfied'].includes(transition.executionKind)) {
            throw this.error('E2EE_AUTHORITY_TRANSITION_OWNER_MISMATCH');
        }
        if (previous && previous.state !== 'not_found') {
            if (transition.ticket !== previous.ticket) {
                throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
            const revision = BigInt(transition.transitionRevision);
            const priorRevision = BigInt(previous.transitionRevision);
            if (revision < priorRevision) return previous;
            if (previous.state !== 'queued' && transition.state !== 'queued' && transition.expiresAt !== previous.expiresAt) {
                throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
            if (revision === priorRevision) {
                if (canonicalAuthorityJson(transition) !== canonicalAuthorityJson(previous)) {
                    throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
                }
                return previous;
            }
            if (['committed', 'cancelled', 'expired', 'rejected'].includes(previous.state)) {
                throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
            const scopeChanged = transition.roomIncarnationId !== previous.roomIncarnationId ||
                transition.serverAuthorityRevision !== previous.serverAuthorityRevision;
            if (((previous.executionKind !== null || transition.executionKind === null) && scopeChanged) ||
                (previous.executionKind !== null && transition.executionKind !== previous.executionKind) ||
                (previous.executor && transition.executor &&
                    canonicalAuthorityJson(transition.executor) !== canonicalAuthorityJson(previous.executor)) ||
                (previous.preparedTarget && transition.preparedTarget &&
                    canonicalAuthorityJson(transition.preparedTarget) !== canonicalAuthorityJson(previous.preparedTarget))) {
                throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
            }
        }
        this.transition = transition;
        return transition;
    }

    acceptPrepareRefusal(response) {
        const refusal = assertRoomAuthorityPrepareRefusal(response);
        if (this.nativeStarted) throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        if (this.transition && BigInt(refusal.authorityTransition.transitionRevision) < BigInt(this.transition.transitionRevision)) {
            throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        }
        const accepted = this.acceptResponse(refusal.authorityTransition);
        if (accepted.state !== 'rejected') throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        return refusal;
    }

    async request(event, fields) {
        {
            const disposition = this.assertCurrent();
            if (disposition) return disposition;
        }
        const result = await this.trackRequest(this.manager._requestAuthorityWire(event, {
            serverProfileId: this.lease.serverProfileId,
            requesterDeviceId: this.lease.deviceId,
            operationId: this.operationId,
            ...fields
        }, this.lease, this.owner, response => this.acceptResponse(response)));
        if (result.outcome === 'refused') return result;
        if (this.transition.executionKind !== null && this.transition.state !== 'not_found') {
            this.manager._assertRoomAuthorityIncarnation(this.lease.roomId, this.transition.roomIncarnationId);
        }
        return this.transition;
    }

    async acquire() {
        const result = await this.request('e2eeAcquireAuthorityTransition', {
            roomId: this.lease.roomId, intentKind: this.intentKind, target: this.target
        });
        if (result.outcome === 'refused') return result;
        return await this.waitFor(state => state !== 'queued');
    }

    refusedTerminal() {
        return !this.nativeStarted && TERMINAL_REFUSAL_CODES.includes(this.failure?.code);
    }

    serverRefusedTerminal() {
        return this.terminalRefusal !== null;
    }

    checkTerminal() {
        const state = this.transition?.state;
        if (state === 'not_found') throw this.error(this.nativeStarted ? 'E2EE_AUTHORITY_TRANSITION_UNRESOLVED' : 'E2EE_AUTHORITY_TRANSITION_NOT_FOUND');
        if (['cancelled', 'expired', 'rejected'].includes(state)) {
            const error = this.error(state === 'rejected' ? 'E2EE_AUTHORITY_TRANSITION_CONFLICT' : `E2EE_AUTHORITY_TRANSITION_${state.toUpperCase()}`);
            error.details = { reason: this.transition.reason, stage: this.transition.stage };
            throw markExpectedPrecondition(error);
        }
    }

    async waitFor(predicate) {
        this.checkTerminal();
        if (predicate(this.transition.state)) return this.transition;
        if (this.waiter) throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        return await new Promise((resolve, reject) => {
            let reading = false;
            let scheduled = false;
            let settled = false;
            let unsubscribe = null;
            let unsubscribeConnection = null;
            const finish = (error, value = this.transition) => {
                if (settled) return;
                settled = true;
                unsubscribe?.();
                unsubscribeConnection?.();
                this.waiter = null;
                if (error) reject(error); else resolve(value);
            };
            const read = async () => {
                if (settled || reading) { scheduled = !settled; return; }
                reading = true;
                try {
                    const result = await this.request('e2eeGetAuthorityTransition', {});
                    if (result.outcome === 'refused') { finish(null, result); return; }
                    this.checkTerminal();
                    if (predicate(this.transition.state)) finish();
                } catch (error) { finish(error); }
                finally {
                    reading = false;
                    if (scheduled && !settled) { scheduled = false; queueMicrotask(read); }
                }
            };
            this.waiter = { cancel: error => finish(error), refuse: result => finish(null, result), wake: () => { queueMicrotask(read); } };
            try {
                unsubscribeConnection = this.manager.socketGateway.subscribe(() => {
                    try {
                        this.manager.socketGateway.assertConnectionLease(this.lease.connectionLease, 'room authority turn wait');
                    } catch (error) { finish(error); }
                });
                unsubscribe = this.manager.socketGateway.subscribeInboundEvents(envelope => {
                    if (envelope.event !== 'e2eeAuthorityTransitionChanged') return;
                    const notification = assertAuthorityTransitionChanged(envelope.data);
                    if (notification.serverProfileId === this.lease.serverProfileId && notification.operationId === this.operationId && notification.transitionId === this.transition.transitionId) this.waiter?.wake();
                }, { owner: 'client-v2-room-authority-waiter' });
                queueMicrotask(read);
            } catch (error) {
                finish(error);
            }
        });
    }

    binding() {
        {
            const disposition = this.assertCurrent();
            if (disposition) return disposition;
        }
        return { operationId: this.operationId, transitionId: this.transition.transitionId, expectedTransitionRevision: this.transition.transitionRevision };
    }

    async seal(target = null) {
        {
            const disposition = this.assertCurrent();
            if (disposition) return disposition;
        }
        const transition = this.transition;
        if (transition?.state !== 'prepared') throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        const preparedTarget = target ?? transition.preparation.result;
        const sealed = await this.request('e2eeSealAuthorityTransition', {
            ...this.binding(), roomIncarnationId: transition.roomIncarnationId, preparedTarget
        });
        if (sealed.outcome === 'refused') return await this.manager._settleRoomStateRefusal(sealed, this.lease);
        if (sealed.state !== 'sealed' || canonicalAuthorityJson(sealed.preparedTarget) !== canonicalAuthorityJson(preparedTarget)) throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        return sealed;
    }

    async cancel(stage) {
        {
            const disposition = this.assertCurrent();
            if (disposition) return disposition;
        }
        if (['cancelled', 'expired', 'rejected'].includes(this.transition?.state)) return this.transition;
        if (this.transition?.state === 'committed') throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        const cancelled = await this.request('e2eeCancelAuthorityTransition', {
            ...this.binding(),
            stage
        });
        if (cancelled.outcome === 'refused') return await this.manager._settleRoomStateRefusal(cancelled, this.lease);
        if (cancelled.state !== 'cancelled') throw this.error('E2EE_AUTHORITY_TRANSITION_CONFLICT');
        return cancelled;
    }
}

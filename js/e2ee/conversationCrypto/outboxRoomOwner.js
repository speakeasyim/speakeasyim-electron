import { ROOM_AUTHORITY_SEND_WAIT_CODE } from './sendPipeline.js';
import { outboxChunkKeys } from './senderOutboxMigration.js';
import { ROOM_CHAT_REFUSAL_CODES } from '../../../shared/chatDtoContract.mjs';
import { staleLeaseRejection } from './staleSessionLease.js';
import { isExpectedPreconditionError } from '../../client-v2/shared/preconditionErrorCodes.js';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES, MEMBERSHIP_COMMIT_REFUSAL_CODES, UNRESOLVABLE_COMMIT_CODES, TERMINAL_MUTATION_REFUSAL_CODES } from '../../../shared/e2eeDeliveryContract.mjs';
import { outboxIdentity, outboxKey } from './senderOutboxMigration.js';
import { isOwnedWorkerPoolCancellation } from '../E2eeMlsWorkerPool.js';

const MEMBERSHIP_REFUSALS = new Set(MEMBERSHIP_COMMIT_REFUSAL_CODES);
const POLICY_REFUSALS = new Set([ATTACHMENT_UPLOAD_REFUSAL_CODES.storageQuota, ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull, ATTACHMENT_UPLOAD_REFUSAL_CODES.disabled, ATTACHMENT_UPLOAD_REFUSAL_CODES.tooLarge, ROOM_CHAT_REFUSAL_CODES.reactionsDisabled, ROOM_CHAT_REFUSAL_CODES.editsDisabled, ROOM_CHAT_REFUSAL_CODES.editWindowClosed, ...TERMINAL_MUTATION_REFUSAL_CODES]);
function markDeliveryTrace(trace, field) {
    if (trace) trace[field] = Date.now();
}

const WAKE_REASONS = new Set(['identity', 'welcome', 'room-ready', 'session-capacity', 'parent-adopted', 'invitation', 'retry']);
const DISCARD_ADMISSIONS = new Set(['user', 'adopted']);

export function outboxFailure(record, code) {
    const current = record.prepared?.requestData;
    const bytes = current?.encryptedAttachmentEvent ?? current;
    const proven = bytes !== undefined && record.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(bytes));
    return { code, kind: code === 'E2EE_DM_INVITATION_PENDING' ? 'awaiting'
        : code === 'E2EE_DM_INVITATION_ENDED' ? 'refused'
        : UNRESOLVABLE_COMMIT_CODES.includes(code) ? 'unresolvable'
        : MEMBERSHIP_REFUSALS.has(code) ? 'refused' : POLICY_REFUSALS.has(code) ? 'policy'
            : bytes !== undefined && !proven ? 'unconfirmed' : 'transient' };
}

export function outboxPhase(record) {
    if (record.disposition !== 'pending') return record.disposition;
    if (record.failure !== null) return 'held';
    if (record.prepared !== null) return record.intent.operationType === 'attachment.upload' ? 'complete' : 'commit';
    if (record.upload?.binaryStored === true) return 'complete';
    if (record.upload !== null) return record.intent.payload.messageId === null ? 'parent' : 'bin';
    return 'queued';
}

export function reduceOutbox(record, event) {
    if (record.disposition !== 'pending' && event.type !== 'adopted-by-history') return { record, effects: [] };
    const next = structuredClone(record);
    switch (event.type) {
    case 'admitted': break;
    case 'wake':
        if (!WAKE_REASONS.has(event.reason)) throw new Error('Unknown outbox wake');
        if (next.failure === null) return { record, effects: ['execute'] };
        if (next.failure.kind === 'unresolvable') return { record, effects: [] };
        if (next.failure.kind === 'refused' || next.failure.kind === 'policy'
            || (next.failure.kind === 'awaiting' && event.reason !== 'invitation')) return { record, effects: [] };
        next.failure = null;
        break;
    case 'retry':
        if (next.failure === null) return { record, effects: ['execute'] };
        if (next.failure.kind === 'unresolvable') return { record, effects: [] };
        next.failure = null;
        break;
    case 'reply':
        for (const field of ['intent', 'prepared', 'provenUncommitted', 'upload', 'failure']) {
            if (Object.hasOwn(event.patch, field)) next[field] = structuredClone(event.patch[field]);
        }
        break;
    case 'adopted-by-history':
        next.disposition = 'adopted'; next.acceptedEvent = event.event; next.failure = null;
        break;
    case 'discard': next.disposition = 'discarded'; break;
    case 'retire': return { record, effects: [] };
    default: throw new Error('Unknown outbox event');
    }
    if (event.type === 'reply' && event.patch.provenUncommitted !== undefined && next.prepared !== null) {
        const bytes = next.prepared.requestData.encryptedAttachmentEvent ?? next.prepared.requestData;
        if (next.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(bytes))) next.failure = null;
    }
    next.phase = event.type === 'reply' && event.patch.phase !== undefined ? event.patch.phase : outboxPhase(next);
    next.revision += 1;
    return { record: next, effects: next.disposition === 'pending' && next.failure === null ? ['execute'] : [] };
}

export class OutboxRoomOwner {
    constructor(manager, roomId, lease, predecessorJoin = Promise.resolve()) {
        this.manager = manager;
        this.roomId = roomId;
        this.lease = lease;
        this.retired = false;
        this.retirement = new Error('Outbox room owner retired');
        this.wakeReasons = new Set();
        this.drain = null;
        this.predecessorJoin = predecessorJoin;
        this.controls = Promise.resolve();
        this.retirementJoin = null;
    }

    assertCurrent(context, cause) {
        if (this.retired) throw this.retirement;
        context.assertCurrent('outbox room owner', cause);
    }

    cancelledBy(error) {
        if (error === this.retirement) return true;
        if (this.retired && isOwnedWorkerPoolCancellation(this.lease.worker, error)) return true;
        const rejection = staleLeaseRejection(error);
        return this.retired && rejection?.kind === 'superseded'
            && rejection.sessionGeneration === this.lease.generation
            && (rejection.roomId === null
                || (rejection.roomId === this.roomId && rejection.roomGeneration === this.lease.roomLease.generation));
    }

    retiredOutcome(error, { reported }) {
        if (this.cancelledBy(error)) return this.retirement;
        if (staleLeaseRejection(error) !== null) return error;
        if (isExpectedPreconditionError(error)) this.manager.logger.client.debug('[ConversationCryptoManager] Retired outbox owner left operation to its successor', { roomId: this.roomId, code: error.code });
        else if (!reported) this.manager._recordError(error);
        return this.retirement;
    }

    async pending(record, context) {
        this.assertCurrent(context);
        const current = await this.manager._decryptedEventCache.readOutbox(record.roomId, record.clientEventId, context);
        this.assertCurrent(context);
        const pending = current !== null && current.disposition === 'pending';
        if (!pending) this.manager._deliveryTracesByClientEventId.delete(record.clientEventId);
        return pending;
    }

    async reply(record, context, patch) {
        this.assertCurrent(context);
        const result = await this.manager._decryptedEventCache.applyOutboxEvent(record, { type: 'reply', patch }, context);
        this.assertCurrent(context);
        if (result.status !== 'applied') return result;
        Object.assign(record, result.record);
        return result;
    }

    async hold(record, code, context) {
        const result = await this.manager._decryptedEventCache.applyOutboxEvent(record,
            { type: 'reply', patch: { failure: outboxFailure(record, code) } }, context);
        return result;
    }

    control(operation) {
        const result = this.controls.then(operation);
        this.controls = result.then(() => undefined, () => undefined);
        return result;
    }

    retry(clientEventId) {
        return this.control(async () => {
            const context = this.manager._leasePersistenceContext(this.lease);
            const records = await this.manager._decryptedEventCache.listOutbox(context, { roomId: this.roomId });
            this.assertCurrent(context);
            if (!records.some(record => record.clientEventId === clientEventId && record.disposition === 'pending')) throw new Error('Pending outbox operation not found');
            for (const record of records) {
                if (record.clientEventId === clientEventId || record.intent.parentClientEventId === clientEventId) {
                    await this.manager._decryptedEventCache.applyOutboxEvent(record, { type: 'retry' }, context);
                }
            }
            this.wake('retry');
            return { status: 'queued', roomId: this.roomId, clientEventId };
        });
    }

    discard(clientEventId, admission, progress = { discarded: [], wake: false }) {
        if (!DISCARD_ADMISSIONS.has(admission)) throw new TypeError('Outbox discard admission is invalid');
        const startedAt = Date.now();
        const refuse = code => {
            this.manager.logger.client.debug('[ConversationCryptoManager] Outbox discard refused', {
                roomId: this.roomId, clientEventId, code, elapsedMs: Date.now() - startedAt
            });
            return { outcome: 'refused', code };
        };
        return this.control(async () => {
            const cache = this.manager._decryptedEventCache;
            const context = this.manager._leasePersistenceContext(this.lease);
            const records = await cache.listOutbox(context, { roomId: this.roomId });
            this.assertCurrent(context);
            const record = records.find(row => row.clientEventId === clientEventId);
            if (!record || record.disposition !== 'pending') {
                if (progress.discarded.length === 0) return refuse('OUTBOX_NOT_PENDING');
                const stored = await cache.readOutbox(this.roomId, clientEventId, context);
                this.assertCurrent(context);
                if (stored !== null) {
                    await this.manager._publishOutboxState(this.lease, [this.roomId]);
                    this.assertCurrent(context);
                    return refuse('OUTBOX_NOT_PENDING');
                }
            } else {
                if (!cache.canDiscardOutbox(record)) return refuse('OUTBOX_DELIVERY_UNCONFIRMED');
                const discarded = new Set([clientEventId]);
                const parent = records.find(row => row.clientEventId === record.intent.parentClientEventId);
                if (parent?.disposition === 'pending') {
                    if (!cache.canDiscardOutbox(parent)) return refuse('OUTBOX_DISCARD_PARENT_UNCONFIRMED');
                    discarded.add(parent.clientEventId);
                }
                for (const row of records) if (row.disposition === 'pending' && discarded.has(row.intent.parentClientEventId)) discarded.add(row.clientEventId);
                const related = records.filter(row => discarded.has(row.clientEventId));
                if (related.some(row => !cache.canDiscardOutbox(row))) return refuse('OUTBOX_DELIVERY_UNCONFIRMED');
                const extras = related.filter(row => row.clientEventId !== clientEventId).flatMap(row => [
                    { recordKey: outboxKey(outboxIdentity(row, row.roomId, row.clientEventId)), record: null, expected: row },
                    ...outboxChunkKeys(row).map(recordKey => ({ recordKey, record: null }))
                ]);
                progress.discarded = [...discarded];
                progress.wake = related.some(row => row.failure?.code === ROOM_AUTHORITY_SEND_WAIT_CODE);
                const result = await cache.applyOutboxEvent(record, { type: 'discard' }, context, extras);
                if (result.status !== 'applied') return refuse('OUTBOX_CHANGED');
            }
            for (const id of progress.discarded) this.manager._deliveryTracesByClientEventId.delete(id);
            try {
                await this.manager._publishOutboxState(this.lease, [this.roomId]);
            } finally {
                if (progress.wake && !this.retired) this.wake('room-ready');
            }
            this.assertCurrent(context);
            return { roomId: this.roomId, clientEventId, discarded: true };
        }).catch(error => {
            if (!this.cancelledBy(error)) throw error;
            const successor = this.manager._outboxSuccessor(this);
            if (successor === null) throw error;
            return successor.discard(clientEventId, 'adopted', progress);
        });
    }

    wake(reason) {
        if (!WAKE_REASONS.has(reason)) throw new Error('Unknown outbox wake reason');
        if (this.retired) return Promise.resolve({ status: 'retired' });
        this.wakeReasons.add(reason);
        if (this.drain !== null) return this.drain;
        const run = this.drainRoom().catch(error => {
            if (this.cancelledBy(error)) return { status: 'retired' };
            throw error;
        });
        this.drain = run.finally(() => {
            this.drain = null;
            if (this.wakeReasons.size > 0 && !this.retired) return this.wake(this.wakeReasons.values().next().value);
        });
        this.drain.catch(error => this.manager._recordError(error));
        return this.drain;
    }

    retire() {
        this.retired = true;
        this.wakeReasons.clear();
        if (this.retirementJoin === null) this.retirementJoin = Promise.allSettled([this.predecessorJoin, this.controls, this.drain]);
        return this.retirementJoin;
    }

    async drainRoom() {
        const { roomId, lease } = this;
        await this.predecessorJoin;
        if (this.retired) return;
        while (this.wakeReasons.size > 0 && !this.retired) {
            const reasons = [...this.wakeReasons];
            this.wakeReasons.clear();
            const context = this.manager._leasePersistenceContext(lease);
            this.assertCurrent(context);
            let records = await this.manager._decryptedEventCache.listOutbox(context, { roomId });
            for (const reason of reasons) {
                let changed = false;
                for (const record of records) {
                    if (record.disposition !== 'pending') continue;
                    const result = await this.manager._decryptedEventCache.applyOutboxEvent(record, { type: 'wake', reason }, context);
                    if (result.record !== record) changed = true;
                }
                if (changed) records = await this.manager._decryptedEventCache.listOutbox(context, { roomId });
            }
            this.manager._publishOutboxRecords(lease, roomId, records);
                const blocked = new Set();
                let roomWaiting = false;
                for (const snapshot of records) {
                    const record = await this.manager._decryptedEventCache.readOutbox(roomId, snapshot.clientEventId, context);
                    if (this.retired) return;
                    if (record === null || record.disposition !== 'pending') {
                        this.manager._deliveryTracesByClientEventId.delete(snapshot.clientEventId);
                        continue;
                    }
                    if (roomWaiting) continue;
                    if (records.some(child => child.disposition === 'pending' && child.intent.operationType === 'attachment.upload'
                        && child.intent.parentClientEventId === record.clientEventId)) continue;
                    const target = `${record.roomId}:${record.intent.visibleTargetEventId ?? record.clientEventId}`;
                    const parent = record.intent.parentClientEventId === null ? null
                        : await this.manager._decryptedEventCache.readOutbox(roomId, record.intent.parentClientEventId, context);
                    if (blocked.has(target)
                        || (record.intent.parentClientEventId !== null && parent?.disposition !== 'adopted'
                            && record.intent.operationType !== 'attachment.upload') || record.failure !== null) {
                        blocked.add(target);
                        continue;
                    }
                    try {
                        this.assertCurrent(context);
                        const readiness = record.prepared !== null && !this.manager._decryptedEventCache.canDiscardOutbox(record)
                            ? { outcome: 'available' }
                            : await this.manager.ensureOutboxExecutionReady(record.roomId,
                                room => this.manager._sendPipeline.awaitOutboxRoomReadiness(record.roomId, room, lease));
                        this.manager._assertSessionLease(lease, 'after outbox readiness');
                        if (readiness.outcome === 'refused') {
                            const current = await this.manager._decryptedEventCache.readOutbox(record.roomId, record.clientEventId, context);
                            if (current?.disposition === 'pending') {
                                const holdResult = await this.hold(current, readiness.code, context);
                                if (holdResult.status === 'applied' && readiness.code === ROOM_AUTHORITY_SEND_WAIT_CODE) roomWaiting = true;
                                if (holdResult.status !== 'absent') blocked.add(target);
                            }
                            await this.manager._publishOutboxState(lease, [roomId]);
                            continue;
                        }
                        if (!await this.pending(record, context)) continue;
                        if (record.prepared === null) {
                            const transition = await this.reply(record, context, { phase: record.intent.operationType === 'attachment.upload' ? 'init' : 'prep' });
                            if (transition.status !== 'applied') continue;
                        }
                        const outcome = record.intent.operationType === 'attachment.upload'
                            ? await this.manager._attachmentUploads.executeOutbox(record, context, this, async parent => {
                                let outcome;
                                try {
                                    outcome = await this.manager._sendPipeline.send(parent.roomId, parent.intent.visibleEventType, parent.intent.payload,
                                        { clientEventId: parent.clientEventId, deliveryTrace: this.manager._deliveryTracesByClientEventId.get(parent.clientEventId) ?? null });
                                } catch (error) {
                                    if (UNRESOLVABLE_COMMIT_CODES.includes(error.code)) {
                                        const held = await this.manager._decryptedEventCache.readOutbox(parent.roomId, parent.clientEventId, context);
                                        if (held?.disposition === 'pending') await this.hold(held, error.code, context);
                                    }
                                    throw error;
                                }
                                const current = await this.manager._decryptedEventCache.readOutbox(parent.roomId, parent.clientEventId, context);
                                if (current === null || current.disposition === 'discarded') throw Object.assign(new Error('Outbox operation discarded'), { code: 'OUTBOX_DISCARDED' });
                                if (current.disposition === 'adopted') return;
                                if (outcome.status !== 'committed') throw Object.assign(new Error(outcome.message ?? 'Attachment parent delivery unconfirmed'),
                                    { code: outcome.code ?? 'E2EE_COMMIT_ACK_UNCONFIRMED' });
                                const deliveryTrace = this.manager._deliveryTracesByClientEventId.get(parent.clientEventId) ?? null;
                                markDeliveryTrace(deliveryTrace, 'localPersistStartedAtMs');
                                const application = await this.manager._decryptedEventCache.adoptSenderApplication(outcome.value.event, context);
                                markDeliveryTrace(deliveryTrace, 'localPersistFinishedAtMs');
                                if (outcome.value.operationTiming) this.manager._sendPipeline.recordOperationApplicationTiming(outcome.value.operationTiming);
                                markDeliveryTrace(deliveryTrace, 'localPublishStartedAtMs');
                                await this.manager._publishApplication(application, 'response', lease, false);
                                markDeliveryTrace(deliveryTrace, 'localPublishFinishedAtMs');
                                this.manager._deliveryTracesByClientEventId.delete(parent.clientEventId);
                            })
                            : await this.manager._sendPipeline.send(record.roomId, record.intent.visibleEventType, record.intent.payload,
                                { clientEventId: record.clientEventId, visibleTargetEventId: record.intent.visibleTargetEventId,
                                    visibleTargetAttachmentId: record.intent.visibleTargetAttachmentId,
                                    deliveryTrace: this.manager._deliveryTracesByClientEventId.get(record.clientEventId) ?? null });
                        this.manager._assertSessionLease(lease, 'after outbox execution');
                        if (outcome.status === 'committed') {
                            const deliveryTrace = this.manager._deliveryTracesByClientEventId.get(record.clientEventId) ?? null;
                            markDeliveryTrace(deliveryTrace, 'localPersistStartedAtMs');
                            const application = await this.manager._decryptedEventCache.adoptSenderApplication(outcome.value.event, context);
                            markDeliveryTrace(deliveryTrace, 'localPersistFinishedAtMs');
                            if (outcome.value.operationTiming) this.manager._sendPipeline.recordOperationApplicationTiming(outcome.value.operationTiming);
                            markDeliveryTrace(deliveryTrace, 'localPublishStartedAtMs');
                            await this.manager._publishApplication(application, 'response', lease, false);
                            markDeliveryTrace(deliveryTrace, 'localPublishFinishedAtMs');
                            this.manager._deliveryTracesByClientEventId.delete(record.clientEventId);
                            record.disposition = 'adopted';
                            record.acceptedEvent = application.event;
                            continue;
                        }
                        const error = Object.assign(new Error(outcome.message ?? 'Delivery unconfirmed'), { code: outcome.code ?? 'E2EE_COMMIT_ACK_UNCONFIRMED' });
                        throw error;
                    } catch (error) {
                        if (this.retired) throw this.retiredOutcome(error, { reported: false });
                        let settled = false;
                        let reported = false;
                        try {
                            this.assertCurrent(context, error);
                            const current = await this.manager._decryptedEventCache.readOutbox(record.roomId, record.clientEventId, context);
                            if (current?.disposition === 'adopted') {
                                settled = true;
                                this.manager._deliveryTracesByClientEventId.delete(record.clientEventId);
                                await this.manager._publishOutboxState(lease, [roomId]);
                                continue;
                            }
                            if (current === null || current.disposition === 'discarded') {
                                this.manager._deliveryTracesByClientEventId.delete(record.clientEventId);
                                continue;
                            }
                            if (error.code === undefined) {
                                this.manager._recordError(error);
                                reported = true;
                            }
                            const holdResult = await this.hold(current, error.code ?? 'OUTBOX_SEND_FAILED', context);
                            if (holdResult.status === 'applied' && error.code === ROOM_AUTHORITY_SEND_WAIT_CODE) roomWaiting = true;
                            settled = true;
                            this.manager.logger.client.debug('[ConversationCryptoManager] Outbox operation retained', { roomId: record.roomId, clientEventId: record.clientEventId, ...current.failure });
                            if (holdResult.status !== 'absent') blocked.add(target);
                            await this.manager._publishOutboxState(lease, [roomId]);
                        } catch (afterError) {
                            if (!this.cancelledBy(afterError)) throw afterError;
                            throw settled ? this.retirement : this.retiredOutcome(error, { reported });
                        }
                    }
                }
        }
    }
}

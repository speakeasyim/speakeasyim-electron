import {
    isPlainObject, requireString, requireSafeInteger, RECENT_APPLICATION_TIMING_LIMIT,
    ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON, ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT
} from './contracts.js';
import { requireRoomSecurityNotice } from '../mlsGroup/normalizers/notices.js';

function compactWorkerMethodDiagnostics(byMethod, methodName) {
    const bucket = byMethod?.[methodName] || null;
    if (!bucket || typeof bucket !== 'object') {
        return Object.freeze({
            count: 0,
            errorCount: 0,
            clientQueueWaitMs: Object.freeze({ p50: null, p95: null }),
            workerQueueWaitMs: Object.freeze({ p50: null, p95: null }),
            workerExecuteMs: Object.freeze({ p50: null, p95: null }),
            totalMs: Object.freeze({ p50: null, p95: null }),
            storageReadCount: 0,
            storageWriteCount: 0,
            profileReadCount: 0,
            profileWriteCount: 0,
            encryptedRecordReadCount: 0,
            encryptedRecordWriteCount: 0,
            deferredStorageAccessCount: 0,
            memoryMutationCount: 0,
            lastErrorCode: null
        });
    }
    return Object.freeze({
        count: Number(bucket.count || 0),
        errorCount: Number(bucket.errorCount || 0),
        clientQueueWaitMs: Object.freeze({
            p50: Number.isFinite(Number(bucket.clientQueueWaitMs?.p50)) ? Number(bucket.clientQueueWaitMs.p50) : null,
            p95: Number.isFinite(Number(bucket.clientQueueWaitMs?.p95)) ? Number(bucket.clientQueueWaitMs.p95) : null
        }),
        workerQueueWaitMs: Object.freeze({
            p50: Number.isFinite(Number(bucket.workerQueueWaitMs?.p50)) ? Number(bucket.workerQueueWaitMs.p50) : null,
            p95: Number.isFinite(Number(bucket.workerQueueWaitMs?.p95)) ? Number(bucket.workerQueueWaitMs.p95) : null
        }),
        workerExecuteMs: Object.freeze({
            p50: Number.isFinite(Number(bucket.workerExecuteMs?.p50)) ? Number(bucket.workerExecuteMs.p50) : null,
            p95: Number.isFinite(Number(bucket.workerExecuteMs?.p95)) ? Number(bucket.workerExecuteMs.p95) : null
        }),
        totalMs: Object.freeze({
            p50: Number.isFinite(Number(bucket.totalMs?.p50)) ? Number(bucket.totalMs.p50) : null,
            p95: Number.isFinite(Number(bucket.totalMs?.p95)) ? Number(bucket.totalMs.p95) : null
        }),
        storageReadCount: Number(bucket.storageReadCount || 0),
        storageWriteCount: Number(bucket.storageWriteCount || 0),
        profileReadCount: Number(bucket.profileReadCount || 0),
        profileWriteCount: Number(bucket.profileWriteCount || 0),
        encryptedRecordReadCount: Number(bucket.encryptedRecordReadCount || 0),
        encryptedRecordWriteCount: Number(bucket.encryptedRecordWriteCount || 0),
        deferredStorageAccessCount: Number(bucket.deferredStorageAccessCount || 0),
        memoryMutationCount: Number(bucket.memoryMutationCount || 0),
        lastErrorCode: bucket.lastErrorCode ? String(bucket.lastErrorCode) : null
    });
}

function compactDecryptOperationDiagnostics(operation) {
    const storage = operation?.storage && typeof operation.storage === 'object' ? operation.storage : {};
    const memory = operation?.memory && typeof operation.memory === 'object' ? operation.memory : {};
    return Object.freeze({
        roomId: (operation?.roomId) || null,
        method: operation?.method ? String(operation.method) : null,
        worker: operation?.worker ? String(operation.worker) : null,
        timing: Object.freeze({
            clientQueueWaitMs: Number.isFinite(Number(operation?.clientQueueWaitMs)) ? Number(operation.clientQueueWaitMs) : null,
            workerQueueWaitMs: Number.isFinite(Number(operation?.workerQueueWaitMs)) ? Number(operation.workerQueueWaitMs) : null,
            workerExecuteMs: Number.isFinite(Number(operation?.workerExecuteMs)) ? Number(operation.workerExecuteMs) : null,
            totalMs: Number.isFinite(Number(operation?.totalMs)) ? Number(operation.totalMs) : null
        }),
        storage: Object.freeze({
            reads: Number(storage.reads || 0),
            writes: Number(storage.writes || 0),
            profileReads: Number(storage.profileReads || 0),
            profileWrites: Number(storage.profileWrites || 0),
            encryptedRecordReads: Number(storage.encryptedRecordReads || 0),
            encryptedRecordWrites: Number(storage.encryptedRecordWrites || 0),
            deferredAccesses: Number(storage.deferredAccesses || 0)
        }),
        memory: Object.freeze({
            activeProfileChanged: memory.activeProfileChanged === true,
            recoveryKeyHandleCountChanged: memory.recoveryKeyHandleCountChanged === true,
            mutationDetected: memory.mutationDetected === true
        }),
        errorCode: operation?.errorCode ? String(operation.errorCode) : null
    });
}

export function compactDecryptWorkerDiagnostics(worker) {
    if (!worker || typeof worker.getDiagnostics !== 'function') {
        return Object.freeze({
            available: false,
            decryptMutationVerdict: Object.freeze({
                observedCount: 0,
                storageWriteCount: 0,
                memoryMutationCount: 0,
                deferredStorageAccessCount: 0,
                verdict: 'not_observed'
            }),
            byMethod: Object.freeze({
                decryptApplicationEvents: compactWorkerMethodDiagnostics(null, 'decryptApplicationEvents'),
                readEncryptedConversationCacheRecords: compactWorkerMethodDiagnostics(null, 'readEncryptedConversationCacheRecords'),
                writeEncryptedConversationCacheRecords: compactWorkerMethodDiagnostics(null, 'writeEncryptedConversationCacheRecords')
            }),
            recentDecryptOperations: Object.freeze([]),
            recentEncryptOperations: Object.freeze([]),
            pool: null
        });
    }
    const diagnostics = worker.getDiagnostics();
    const byMethod = diagnostics?.byMethod || null;
    const verdict = diagnostics?.decryptMutationVerdict || {};
    const recentOperations = Array.isArray(diagnostics?.recentOperations)
        ? diagnostics.recentOperations
        : [];
    return Object.freeze({
        available: true,
        decryptMutationVerdict: Object.freeze({
            observedCount: Number(verdict.observedCount || 0),
            storageWriteCount: Number(verdict.storageWriteCount || 0),
            memoryMutationCount: Number(verdict.memoryMutationCount || 0),
            deferredStorageAccessCount: Number(verdict.deferredStorageAccessCount || 0),
            verdict: String(verdict.verdict || 'not_observed')
        }),
        byMethod: Object.freeze({
            decryptApplicationEvents: compactWorkerMethodDiagnostics(byMethod, 'decryptApplicationEvents'),
            readEncryptedConversationCacheRecords: compactWorkerMethodDiagnostics(byMethod, 'readEncryptedConversationCacheRecords'),
            writeEncryptedConversationCacheRecords: compactWorkerMethodDiagnostics(byMethod, 'writeEncryptedConversationCacheRecords')
        }),
        recentDecryptOperations: Object.freeze(recentOperations
            .filter((operation) => operation?.method === 'decryptApplicationEvents')
            .slice(-10)
            .map(compactDecryptOperationDiagnostics)),
        // Per-encrypt queue-wait vs execute breakdown: the send-path latency
        // discriminator for the worker pool (which worker ran the
        // encrypt, and where its time went).
        recentEncryptOperations: Object.freeze(recentOperations
            .filter((operation) => operation?.method === 'encryptApplicationEvent')
            .slice(-10)
            .map(compactDecryptOperationDiagnostics)),
           pool: diagnostics?.pool ? { ...diagnostics.pool } : null
    });
}

export function finiteRoundedMs(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number * 1000) / 1000 : null;
}

export function operationDuration(startedAtMs, finishedAtMs) {
    if (startedAtMs === null || startedAtMs === undefined || finishedAtMs === null || finishedAtMs === undefined) {
        return null;
    }
    const started = Number(startedAtMs);
    const finished = Number(finishedAtMs);
    if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) {
        return null;
    }
    return finiteRoundedMs(finished - started);
}

function compactOperationApplicationTiming(timing) {
    const attempts = Array.isArray(timing?.attempts) ? timing.attempts : [];
    const finalAttempt = attempts[attempts.length - 1] || null;
    return Object.freeze({
        operationType: String(timing?.operationType || '').trim() || null,
        roomId: (timing?.roomId) || null,
        eventId: timing?.eventId ? String(timing.eventId) : null,
        targetEventId: timing?.targetEventId ? String(timing.targetEventId) : null,
        clientEventId: timing?.clientEventId ? String(timing.clientEventId) : null,
        actorRole: timing?.actorRole ? String(timing.actorRole) : null,
        status: timing?.status === 'FAIL' ? 'FAIL' : 'PASS',
        errorCode: timing?.errorCode ? String(timing.errorCode) : null,
        messageLength: Number.isFinite(Number(timing?.messageLength)) ? Number(timing.messageLength) : null,
        counters: Object.freeze({
            attemptCount: attempts.length
        }),
        durationsMs: Object.freeze({
            sendQueueWait: operationDuration(timing?.queuedAtMs, timing?.operationStartedAtMs),
            sendOperationTotal: operationDuration(timing?.operationStartedAtMs, timing?.operationFinishedAtMs),
            prepare: operationDuration(finalAttempt?.prepareStartedAtMs, finalAttempt?.prepareFinishedAtMs),
            encryptEnqueueToStart: operationDuration(finalAttempt?.encryptEnqueuedAtMs, finalAttempt?.encryptStartedAtMs),
            encrypt: operationDuration(finalAttempt?.encryptStartedAtMs, finalAttempt?.encryptFinishedAtMs),
            outboundSend: operationDuration(finalAttempt?.outboundStartedAtMs, finalAttempt?.outboundFinishedAtMs),
            localDecryptedPersist: operationDuration(timing?.localPersistStartedAtMs, timing?.localPersistFinishedAtMs),
            localConversationPublish: operationDuration(timing?.localPublishStartedAtMs, timing?.localPublishFinishedAtMs),
            inboundDecrypt: operationDuration(timing?.decryptStartedAtMs, timing?.decryptFinishedAtMs),
            inboundDecryptedPersist: operationDuration(timing?.inboundPersistStartedAtMs, timing?.inboundPersistFinishedAtMs),
            inboundConversationPublish: operationDuration(timing?.inboundPublishStartedAtMs, timing?.inboundPublishFinishedAtMs),
            inboundHandleTotal: operationDuration(timing?.inboundHandleStartedAtMs, timing?.inboundHandleFinishedAtMs)
        }),
        recordedAt: timing?.recordedAt ? String(timing.recordedAt) : new Date().toISOString()
    });
}

export class DiagnosticsRecorder {
    constructor({ source } = {}) {
        this._state = Object.freeze({
            source,
            accessStatus: 'ready',
            e2eeReadiness: 'room-mls-runtime',
            decryptedEventCount: 0,
            publishedConversationEventCount: 0,
            inboundEncryptedEventCount: 0,
            inboundProtocolControlEventCount: 0,
            inboundEncryptedFileUploadCount: 0,
            identityChangeReplayCount: 0,
            skippedSelfAuthoredHistoryEventCount: 0,
            skippedHistoricalForwardSecrecyLossEventCount: 0,
            setAsideSenderRowCount: 0,
            lastSetAsideSenderRow: null,
            setAsideSenderMutationCount: 0,
            lastSetAsideSenderMutation: null,
            rejectedApplicationStructureCount: 0,
            lastRejectedApplicationStructure: null,
            uploadedAttachmentCount: 0,
            lastPreparedApplicationEvent: null,
            lastPendingEncryptedAttachmentUpload: null,
            lastCompletedEncryptedAttachmentUpload: null,
            lastProtocolControlNotice: null,
            recentProtocolControlNotices: Object.freeze([]),
            lastIdentityChangeReplay: null,
            lastHistoricalForwardSecrecyLoss: null,
            deliveryGapPollCount: 0,
            deliveryGapDetectedCount: 0,
            lastDeliveryGapPoll: null,
            lastDeliveryGapDetection: null,
            recentApplicationEventTimings: Object.freeze([]),
            lastError: null
        });
    }

    snapshot() {
        return this._state;
    }

    recordRoomHistoryOperationQueued({ roomId, operationName, queueDepth }) {
        this._state = Object.freeze({
            ...this._state,
            lastRoomHistoryOperation: Object.freeze({
                roomId,
                operationName,
                status: 'queued',
                queuedAt: new Date().toISOString(),
                queueDepth
            })
        });
    }

    recordError(error, context = null) {
        this._state = Object.freeze({
            ...this._state,
            lastError: {
                name: error?.name || 'Error',
                message: error?.message || String(error),
                code: error?.code || null,
                context: isPlainObject(context) ? context : (isPlainObject(error?.context) ? error.context : null)
            }
        });
    }

    recordPublished() {
        this._state = Object.freeze({
            ...this._state,
            publishedConversationEventCount: this._state.publishedConversationEventCount + 1,
            lastError: null
        });
    }

    recordSkippedSelfAuthoredHistoryEvent() {
        this._state = Object.freeze({
            ...this._state,
            skippedSelfAuthoredHistoryEventCount: this._state.skippedSelfAuthoredHistoryEventCount + 1,
            lastError: null
        });
    }

    recordSkippedHistoricalForwardSecrecyLossEvent(event, error) {
        this._state = Object.freeze({
            ...this._state,
            skippedHistoricalForwardSecrecyLossEventCount: this._state.skippedHistoricalForwardSecrecyLossEventCount + 1,
            lastHistoricalForwardSecrecyLoss: Object.freeze({
                roomId: event.roomId,
                eventId: String(event.eventId),
                groupSequence: event.groupSequence,
                epoch: event.epoch,
                reason: error?.message || String(error)
            }),
            lastError: null
        });
    }

    recordSetAsideSenderRow({ event, eventName, direction, setAside }) {
        this._state = Object.freeze({
            ...this._state,
            setAsideSenderRowCount: this._state.setAsideSenderRowCount + 1,
            lastSetAsideSenderRow: Object.freeze({
                roomId: event.roomId,
                eventId: String(event.eventId),
                groupSequence: event.groupSequence,
                eventName,
                direction,
                reason: setAside.reason
            })
        });
    }

    recordSetAsideSenderMutation({ event, eventName, direction, setAside }) {
        this._state = Object.freeze({
            ...this._state,
            setAsideSenderMutationCount: this._state.setAsideSenderMutationCount + 1,
            lastSetAsideSenderMutation: Object.freeze({
                roomId: event.roomId,
                eventId: String(event.eventId),
                groupSequence: event.groupSequence,
                targetEventId: event.visibleTargetEventId === null ? null : String(event.visibleTargetEventId),
                eventName,
                direction,
                reason: setAside.reason
            })
        });
    }

    recordRejectedApplicationStructure({ event, source, inspection }) {
        this._state = Object.freeze({
            ...this._state,
            rejectedApplicationStructureCount: this._state.rejectedApplicationStructureCount + 1,
            lastRejectedApplicationStructure: Object.freeze({
                roomId: event?.roomId ? String(event.roomId) : null,
                eventId: event?.eventId === null || event?.eventId === undefined ? null : String(event.eventId),
                groupSequence: Number.isSafeInteger(Number(event?.groupSequence))
                    ? Number(event.groupSequence)
                    : null,
                source: String(source || 'unknown'),
                reason: String(inspection?.reason || 'invalid-structure'),
                path: inspection?.violation?.path ?? inspection?.forbiddenAliases?.[0] ?? null,
                forbiddenAliasCount: Array.isArray(inspection?.forbiddenAliases)
                    ? inspection.forbiddenAliases.length
                    : 0
            }),
            lastError: null
        });
    }

    rememberProtocolControlNoticeDiagnostic(notice) {
        const normalized = Object.freeze({
            roomId: requireString(notice.roomId, 'protocolControlNotice.roomId'),
            eventId: requireString(notice.eventId, 'protocolControlNotice.eventId'),
            reason: requireString(notice.reason, 'protocolControlNotice.reason'),
            userIdentityGeneration: notice.userIdentityGeneration === null || notice.userIdentityGeneration === undefined
                ? null
                : requireSafeInteger(notice.userIdentityGeneration, 'protocolControlNotice.userIdentityGeneration', { min: 1 })
        });
        const previousRecent = Array.isArray(this._state.recentProtocolControlNotices)
            ? this._state.recentProtocolControlNotices
            : [];
        const deduped = previousRecent.filter((entry) => !(
            entry.roomId === normalized.roomId &&
            entry.eventId === normalized.eventId &&
            entry.reason === normalized.reason
        ));
        this._state = Object.freeze({
            ...this._state,
            lastProtocolControlNotice: normalized,
            recentProtocolControlNotices: Object.freeze([...deduped, normalized].slice(-25)),
            lastError: null
        });
    }

    rememberRoomSecurityNoticeDiagnostic(notice) {
        const normalized = requireRoomSecurityNotice(notice, 'roomSecurityNotice');
        if (normalized.noticeKind !== ROOM_SECURITY_NOTICE_KIND_IDENTITY_REPLACEMENT) {
            return;
        }
        this.rememberProtocolControlNoticeDiagnostic(Object.freeze({
            roomId: normalized.roomId,
            eventId: `security:${normalized.noticeId}`,
            reason: ROOM_MLS_IDENTITY_REPLACEMENT_NOTICE_REASON,
            userIdentityGeneration: normalized.userIdentityGeneration
        }));
    }

    recordInboundEncryptedEvent() {
        this._state = Object.freeze({
            ...this._state,
            inboundEncryptedEventCount: this._state.inboundEncryptedEventCount + 1
        });
    }

    recordInboundProtocolControlEvent() {
        this._state = Object.freeze({
            ...this._state,
            inboundProtocolControlEventCount: this._state.inboundProtocolControlEventCount + 1
        });
    }

    recordInboundEncryptedFileUpload() {
        this._state = Object.freeze({
            ...this._state,
            inboundEncryptedFileUploadCount: this._state.inboundEncryptedFileUploadCount + 1
        });
    }

    recordIdentityChangeReplay(summary) {
        this._state = Object.freeze({
            ...this._state,
            identityChangeReplayCount: this._state.identityChangeReplayCount + 1,
            lastIdentityChangeReplay: Object.freeze({
                roomIds: Object.freeze([...summary.roomIds]),
                changedUserId: summary.changedUserId,
                replayedRoomCount: summary.replayedRoomCount,
                processedEventCount: summary.processedEventCount,
                publishedApplicationCount: summary.publishedApplicationCount,
                publishedProtocolControlCount: summary.publishedProtocolControlCount,
                publishedSecurityNoticeCount: Number(summary.publishedSecurityNoticeCount || 0)
            }),
            lastError: null
        });
    }

    recordPreparedApplicationEvent(event) {
        this._state = Object.freeze({
            ...this._state,
            lastPreparedApplicationEvent: Object.freeze({
                roomId: event.roomId,
                mlsGroupId: event.mlsGroupId,
                visibleEventType: event.visibleEventType,
                groupSequence: event.groupSequence,
                aadEpoch: event.aadEpoch,
                encryptedEpoch: event.encryptedEpoch
            }),
            lastError: null
        });
    }

    recordOperationApplicationTiming(timing) {
        const entry = compactOperationApplicationTiming({
            ...timing,
            recordedAt: new Date().toISOString()
        });
        const recent = Array.isArray(this._state.recentApplicationEventTimings)
            ? [...this._state.recentApplicationEventTimings, entry]
            : [entry];
        while (recent.length > RECENT_APPLICATION_TIMING_LIMIT) {
            recent.shift();
        }
        this._state = Object.freeze({
            ...this._state,
            recentApplicationEventTimings: Object.freeze(recent),
            lastError: timing.status === 'FAIL' ? this._state.lastError : null
        });
        return entry;
    }

    recordDecryptedEvents(count) {
        this._state = Object.freeze({
            ...this._state,
            decryptedEventCount: this._state.decryptedEventCount + count,
            lastError: null
        });
    }

    recordDeliveryGapDetected({ roomId, localSequence, serverSequence, epoch }) {
        this._state = Object.freeze({
            ...this._state,
            deliveryGapDetectedCount: this._state.deliveryGapDetectedCount + 1,
            lastDeliveryGapDetection: Object.freeze({
                roomId,
                localSequence,
                serverSequence,
                epoch,
                detectedAt: new Date().toISOString()
            })
        });
    }

    recordDeliveryGapPoll({ roomCount }) {
        this._state = Object.freeze({
            ...this._state,
            deliveryGapPollCount: this._state.deliveryGapPollCount + 1,
            lastDeliveryGapPoll: Object.freeze({
                roomCount,
                completedAt: new Date().toISOString()
            })
        });
    }

    recordCompletedEncryptedAttachmentUpload({
        uploadId, eventId, roomId, messageId, visibleEventType, groupSequence, isNewCompletion
    }) {
        this._state = Object.freeze({
            ...this._state,
            uploadedAttachmentCount: this._state.uploadedAttachmentCount + (isNewCompletion ? 1 : 0),
            lastCompletedEncryptedAttachmentUpload: Object.freeze({
                uploadId,
                eventId,
                roomId,
                messageId,
                visibleEventType,
                groupSequence,
                completedAt: new Date().toISOString()
            }),
            lastError: null
        });
    }

    recordPendingEncryptedAttachmentUpload({ uploadId, roomId, messageId, attachmentId }) {
        this._state = Object.freeze({
            ...this._state,
            lastPendingEncryptedAttachmentUpload: Object.freeze({
                uploadId,
                roomId,
                messageId,
                attachmentId,
                createdAt: new Date().toISOString()
            })
        });
    }
}

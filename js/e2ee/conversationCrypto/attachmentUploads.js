import { createAttachmentStreamMetadata, encryptAttachmentFile } from './attachmentStreamCrypto.js';
import { outboxIdentity, outboxChunkKey } from './senderOutboxMigration.js';
import { ROOM_UPLOAD_CHUNK_BYTES } from '../../../shared/roomDtoContract.mjs';
import { encodeRoomUploadChunk } from '../../../shared/roomUploadChunkContract.mjs';
import { createStaleSessionOperationError } from './staleSessionLease.js';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES, ATTACHMENT_COMPLETION_PROOF_CODES } from '../../../shared/e2eeDeliveryContract.mjs';
import {
    APPLICATION_EVENT_KIND,
    ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_VERSION,
    RESPONSE_EVENTS,
    base64UrlEncode,
    base64UrlDecode,
    createEncryptedAttachmentDownloadProofHeader,
    requirePlainObject,
    requireSafeInteger,
    requireString
} from './contracts.js';
import { normalizeStoredEvent } from './normalizers.js';
import { createEncryptedAttachmentUploadError } from './errors.js';
export class AttachmentUploads {
    constructor({
        source,
        logger,
        socketGateway,
        request,
        enqueueRoomSend,
        prepareApplicationEvent,
        getIdentity,
        captureSessionLease,
        assertSessionLease,
        leasePersistenceContext,
        buildBase,
        currentUser,
        cache,
        publishApplication,
        publishConversationEvent,
        applicationToConversationEnvelope,
        diagnosticsRecorder,
        wakeCapacity
    } = {}) {
        if (!socketGateway || typeof socketGateway !== 'object') {
            throw new Error('[AttachmentUploads] socketGateway is required');
        }
        for (const [name, value] of Object.entries({
            request,
            enqueueRoomSend,
            prepareApplicationEvent,
            getIdentity,
            captureSessionLease,
            assertSessionLease,
            leasePersistenceContext,
            buildBase,
            currentUser,
            publishApplication,
            publishConversationEvent,
            applicationToConversationEnvelope
        })) {
            if (typeof value !== 'function') {
                throw new Error(`[AttachmentUploads] ${name} is required`);
            }
        }
        if (!cache || typeof cache.getApplication !== 'function') {
            throw new Error('[AttachmentUploads] cache is required');
        }
        if (!diagnosticsRecorder) {
            throw new Error('[AttachmentUploads] diagnosticsRecorder is required');
        }
        this.source = source;
        this.logger = logger;
        this.socketGateway = socketGateway;
        this._request = request;
        this._enqueueRoomSend = enqueueRoomSend;
        this._prepareApplicationEvent = prepareApplicationEvent;
        this._getIdentity = getIdentity;
        this._captureSessionLease = captureSessionLease;
        this._assertSessionLease = assertSessionLease;
        this._leasePersistenceContext = leasePersistenceContext;
        this._buildBase = buildBase;
        this._currentUser = currentUser;
        this._cache = cache;
        this._publishApplication = publishApplication;
        this._publishConversationEvent = publishConversationEvent;
        this._applicationToConversationEnvelope = applicationToConversationEnvelope;
        if (typeof wakeCapacity !== 'function') throw new TypeError('wakeCapacity is required');
        this._wakeCapacity = wakeCapacity;
        this._diagnosticsRecorder = diagnosticsRecorder;
        this._pendingUploads = new Map();
        this._pendingUploadCompletions = new Map();
        this._discardPromises = new Map();
        this._completedUploadsByUploadId = new Map();
        this._retiredUploadsByUploadId = new Map();
    }

    snapshot() {
        return Object.freeze({
            pendingUploadCount: this._pendingUploads.size,
            completedUploadCount: this._completedUploadsByUploadId.size
        });
    }

    clear() {
        this._pendingUploads.clear();
        this._completedUploadsByUploadId.clear();
        this._retiredUploadsByUploadId.clear();
    }

    retireRoomStateForRuntimeReset({ roomId }) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        for (const [uploadId, pending] of this._pendingUploads) {
            if (pending.roomId !== normalizedRoomId) {
                continue;
            }
            this._retiredUploadsByUploadId.set(uploadId, this._captureUploadReceipt(pending));
            const error = createStaleSessionOperationError('retired room upload', { kind: 'superseded',
                sessionGeneration: pending.sessionLease.generation, roomId: pending.sessionLease.roomLease.roomId,
                roomGeneration: pending.sessionLease.roomLease.generation });
            this._pendingUploadCompletions.get(uploadId)?.reject(error);
            if (!pending.finalizeStarted) {
                this._pendingUploads.delete(uploadId);
            }
        }
        for (const [uploadId, completion] of this._completedUploadsByUploadId) {
            if (completion.receipt.roomId === normalizedRoomId) {
                this._retiredUploadsByUploadId.set(uploadId, completion.receipt);
                this._completedUploadsByUploadId.delete(uploadId);
            }
        }
    }

    _captureUploadReceipt(pending) {
        return Object.freeze({
            serverProfileId: pending.sessionLease.serverProfileId,
            roomId: pending.roomId,
            attachmentId: pending.attachmentId,
            ciphertextSize: pending.ciphertextSize,
            event: pending.commitStarted ? this._pendingEventIdentity(pending) : null
        });
    }

    _assertUploadResponseMatchesReceipt(payload, receipt) {
        for (const field of ['serverProfileId', 'roomId', 'attachmentId', 'ciphertextSize']) {
            if (payload[field] !== receipt[field]) {
                throw new Error(`[ConversationCryptoManager] encrypted upload response.${field} does not match retired upload`);
            }
        }
        if (payload.success !== true) {
            throw new Error('[ConversationCryptoManager] retired upload response was not successful');
        }
    }

    isRetiredEvent(event) {
        for (const retired of this._retiredUploadsByUploadId.values()) {
            if (retired.event && retired.event.roomId === event.roomId && retired.event.clientEventId === event.clientEventId) {
                this._assertStoredEventMatchesIdentity(event, retired.event);
                return true;
            }
        }
        return false;
    }

    rejectAll(reason) {
        const uploadIds = [...this._pendingUploadCompletions.keys()];
        for (const uploadId of uploadIds) {
            const error = new Error(`[ConversationCryptoManager] encrypted attachment upload cancelled: ${reason}`);
            error.code = 'E2EE_UPLOAD_CANCELLED';
            this._rejectCompletion(uploadId, error);
        }
    }

    matchesPendingEvent(event) {
        return this._findPendingForStoredEvent(event) !== null;
    }

    async handleEventAvailable(event, direction = 'push') {
        const stored = normalizeStoredEvent(event);
        if (this.isRetiredEvent(stored)) {
            return null;
        }
        const match = this._findPendingForStoredEvent(stored);
        if (!match) {
            return null;
        }
        const sessionLease = match.pending.sessionLease;
        this._assertSessionLease(sessionLease, 'attachment push finalize start');
        this._assertStoredEventMatchesIdentity(stored, this._pendingEventIdentity(match.pending));
        const existing = this._cache.getApplicationForEvent(stored);
        if (!existing) {
            const application = Object.freeze({
                event: stored,
                visibleEventType: 'attachment.add',
                payload: match.pending.applicationPayload
            });
            const remembered = await this._cache.rememberAndPersistApplication(
                application,
                this._leasePersistenceContext(sessionLease)
            );
            this._assertSessionLease(sessionLease, 'before attachment push publication');
            await this._publishApplication(remembered, direction, sessionLease);
            this._assertSessionLease(sessionLease, 'after attachment push publication');
        }
        this._assertSessionLease(sessionLease, 'before attachment push completion effect');
        this._pendingUploads.delete(match.uploadId);
        this._recordCompleted(match.uploadId, stored, match.pending);
        this._resolveCompletion(match.uploadId, { uploadId: match.uploadId, event: stored });
        return this._cache.getApplicationForEvent(stored);
    }

    async handleFileUploaded(data) {
        const payload = requirePlainObject(data, 'upload completion');
        if (payload.success !== true) throw new Error('Encrypted upload response was not successful');
        const event = normalizeStoredEvent(payload.event);
        const lease = this._captureSessionLease(event.roomId);
        const application = await this._cache.adoptSenderApplication(event, this._leasePersistenceContext(lease));
        await this._publishApplication(application, 'response', lease);
    }

    async handleFileBinaryStored(data) {
        const payload = requirePlainObject(data, 'e2eeEncryptedRoomFileBinaryStored.data');
        const uploadId = requireString(payload.uploadId, 'uploadId');
        const retired = this._retiredUploadsByUploadId.get(uploadId);
        if (retired) {
            this._assertUploadResponseMatchesReceipt(payload, retired);
            return;
        }
        const pending = this._pendingUploads.get(uploadId);
        if (!pending) {
            return;
        }
        if (
            pending.roomId !== requireString(payload.roomId, 'roomId') ||
            pending.attachmentId !== requireString(payload.attachmentId, 'attachmentId') ||
            pending.ciphertextSize !== requireSafeInteger(payload.ciphertextSize, 'ciphertextSize', { min: 1 }) ||
            !pending.finalChunk ||
            payload.success !== true
        ) {
            throw new Error('[ConversationCryptoManager] encrypted upload binary-store response does not match pending upload');
        }
        this._assertSessionLease(pending.sessionLease, 'attachment binary-store response');
        this._resolveCompletion(uploadId, { uploadId, binaryStored: true });
    }

    async handleFileChunkStored(payload) {
        const uploadId = requireString(payload.uploadId, 'uploadId');
        const pending = this._pendingUploads.get(uploadId);
        if (!pending) return;
        if (pending.finalChunk || requireSafeInteger(payload.chunkIndex, 'chunkIndex') !== pending.chunkIndex) throw new Error('Encrypted upload acknowledgement does not match its chunk');
        this._assertSessionLease(pending.sessionLease, 'attachment chunk acknowledgement');
        this._resolveCompletion(uploadId, { uploadId, chunkIndex: payload.chunkIndex });
    }

    async handleSocketError(data) {
        const payload = requirePlainObject(data, 'socket error payload');
        const errorPayload = requirePlainObject(payload.error, 'socket error payload.error');
        if (errorPayload.code !== 'E2EE_UPLOAD_ERROR') {
            return;
        }
        const uploadId = typeof errorPayload.details?.uploadId === 'string'
            ? errorPayload.details.uploadId
            : '';
        if (!uploadId) {
            return;
        }
        this._rejectCompletion(uploadId, createEncryptedAttachmentUploadError(errorPayload, uploadId));
    }

    async admit(upload, admitOperation) {
        requirePlainObject(upload, 'upload');
        const roomId = requireString(upload.roomId, 'upload.roomId');
        const messageId = upload.messageId === null ? null : requireString(upload.messageId, 'upload.messageId');
        const lease = this._captureSessionLease();
        upload.signal?.throwIfAborted();
        if (upload.file.size !== upload.size || upload.size < 1) throw new Error('Attachment size mismatch');
        const attachmentId = crypto.randomUUID();
        const clientEventId = crypto.randomUUID();
        const parentClientEventId = messageId === null ? crypto.randomUUID() : null;
        const attachmentMetadata = await createAttachmentStreamMetadata({ attachmentId, messageId,
            filename: requireString(upload.filename, 'filename'), mimeType: requireString(upload.mimeType, 'mimeType'),
            plaintextSize: upload.size });
        const context = this._leasePersistenceContext(lease);
        const identity = outboxIdentity(this._getIdentity().scope, roomId, clientEventId);
        const written = [];
        let admitted = false;
        let admissionFailure = null;
        try {
            let chunkIndex = 0;
            for await (const bytes of encryptAttachmentFile(upload.file, attachmentMetadata)) {
                upload.signal?.throwIfAborted();
                this._assertSessionLease(lease, 'attachment admission encryption');
                const recordKey = outboxChunkKey(identity, chunkIndex);
                written.push(recordKey);
                await this._cache.writeOutboxChunk(identity, chunkIndex++, base64UrlEncode(bytes), context);
                upload.signal?.throwIfAborted();
                this._assertSessionLease(lease, 'attachment admission chunk persistence');
            }
            const parent = parentClientEventId === null ? null : {
                operationType: 'message.create', visibleEventType: 'message.create',
                payload: { message: 'Attachment', type: 'text', metadata: { type: 'attachment' }, replyToId: null, replyTo: null,
                    mentions: [], userDisplayName: this._currentUser().displayName },
                visibleTargetEventId: null, visibleTargetAttachmentId: null, parentClientEventId: null, attachment: null
            };
            const result = await admitOperation({ roomId, clientEventId, parent,
                intent: { operationType: 'attachment.upload', visibleEventType: 'attachment.add',
                    payload: { attachmentId, messageId, filename: attachmentMetadata.filename, mimeType: attachmentMetadata.mimeType,
                        plaintextSize: attachmentMetadata.plaintextSize, e2ee: attachmentMetadata },
                    visibleTargetEventId: messageId === null ? null : Number(messageId),
                    visibleTargetAttachmentId: attachmentId, parentClientEventId, attachment: attachmentMetadata },
                });
            admitted = result?.outcome !== 'refused';
            return result;
        } catch (error) {
            admissionFailure = error;
            if (error.code === 'OUTBOX_STORAGE_FULL') return { outcome: 'refused', code: 'OUTBOX_STORAGE_FULL',
                message: "Couldn't save this message to send later — free up space or remove the attachment." };
            throw error;
        } finally {
            if (!admitted) {
                try { await this._cache.deleteUnadmittedOutboxChunks(identity, written, context); }
                catch (error) {
                    if (admissionFailure !== null) throw new AggregateError([admissionFailure, error], 'Attachment admission and chunk cleanup failed');
                    throw error;
                }
            }
        }
    }

    async executeOutbox(record, context, owner, executeParent) {
        record = await this._cache.readOutbox(record.roomId, record.clientEventId, context);
        if (record === null || record.disposition !== 'pending') return { status: 'absent' };
        const lease = this._captureSessionLease(record.roomId);
        const save = async (patch) => {
            const result = await owner.reply(record, context, patch);
            if (result.status !== 'applied') throw Object.assign(new Error('Outbox attachment changed'), { code: 'OUTBOX_CHANGED' });
        };
        const assertPending = async () => {
            if (!await owner.pending(record, context)) throw Object.assign(new Error('Outbox attachment discarded'), { code: 'OUTBOX_DISCARDED' });
        };
        context.assertCurrent('attachment outbox start');
        const complete = async () => {
            await assertPending();
            try {
                const data = await this._request(record.prepared.requestEvent, record.upload.completionRequest, RESPONSE_EVENTS.fileUploaded);
                this._assertSessionLease(lease, 'attachment completion replay');
                return { status: 'committed', value: { event: normalizeStoredEvent(data.event) } };
            } catch (error) {
                if (ATTACHMENT_COMPLETION_PROOF_CODES.includes(error.code)) {
                    record.provenUncommitted.push(record.prepared.requestData.encryptedAttachmentEvent);
                    const patch = { provenUncommitted: record.provenUncommitted, failure: null };
                    if (error.code === ATTACHMENT_UPLOAD_REFUSAL_CODES.sessionMissing) patch.upload = null;
                    await save(patch);
                }
                throw error;
            }
        };
        const attachment = record.intent.attachment;
        const prepareCompletion = async () => {
            await assertPending();
            if (record.prepared !== null && record.provenUncommitted.some(proof => JSON.stringify(proof) === JSON.stringify(record.prepared.requestData.encryptedAttachmentEvent))) {
                record.prepared = null;
                await save({ prepared: null });
            }
            if (record.prepared === null) {
                const prepared = await this._prepareApplicationEvent(
                    record.roomId, 'attachment.add', record.intent.payload, record.clientEventId, null, null,
                    { sessionLease: lease, visibleTargetEventId: record.intent.visibleTargetEventId, visibleTargetAttachmentId: attachment.attachmentId }
                );
                await assertPending();
                if (prepared.outcome === 'refused') return prepared;
                const event = { ...prepared.base, roomId: record.roomId, mlsGroupId: prepared.group.mlsGroupId,
                    groupSequence: prepared.groupSequence, epoch: prepared.epoch, eventKind: APPLICATION_EVENT_KIND,
                    visibleEventType: 'attachment.add', visibleTargetEventId: record.intent.visibleTargetEventId,
                    visibleTargetAttachmentId: attachment.attachmentId, senderDeviceId: prepared.scope.deviceId, recipientDeviceId: null,
                    clientEventId: record.clientEventId, reservationId: prepared.reservationId,
                    mlsMessage: prepared.mlsMessage, authenticatedData: prepared.authenticatedData };
                record.prepared = { requestEvent: 'e2eeCompleteEncryptedRoomFileUpload', requestData: {
                    ...prepared.base, roomId: record.roomId, attachmentId: attachment.attachmentId,
                    uploaderDeviceId: prepared.scope.deviceId, uploadId: record.upload.uploadId, encryptedAttachmentEvent: event
                }, createdAt: prepared.createdAt };
            }
            record.upload.completionRequest = { ...record.prepared.requestData, uploadId: record.upload.uploadId };
            await save({ prepared: record.prepared, upload: record.upload });
            return null;
        };
        let connectionLease;
        let uploadId = record.upload?.uploadId ?? null;
        let retained = record.upload?.binaryStored === true;
        const initializeUpload = async () => {
            connectionLease = this.socketGateway.captureConnectionLease(this.socketGateway.getState().connectionGeneration);
            const session = await this._request('e2eeInitEncryptedRoomFileUpload', {
                ...this._buildBase(lease), roomId: record.roomId, attachmentId: attachment.attachmentId,
                uploaderDeviceId: lease.deviceId, ciphertextSize: attachment.ciphertextSize
            }, RESPONSE_EVENTS.uploadSession, { connectionLease });
            uploadId = requireString(session.uploadId, 'uploadId');
            await assertPending();
            record.upload = { uploadId, completionRequest: null, binaryStored: false };
            await save({ upload: record.upload });
            return uploadId;
        };
        try {
        if (!retained || record.intent.payload.messageId === null) {
            await initializeUpload();
            retained = false;
        }
        await assertPending();
        if (record.intent.parentClientEventId !== null && record.intent.payload.messageId === null) {
            let parent = await this._cache.readOutbox(record.roomId, record.intent.parentClientEventId, context);
            if (parent?.disposition === 'pending') {
                await executeParent(parent);
                parent = await this._cache.readOutbox(record.roomId, record.intent.parentClientEventId, context);
            }
            if (parent === null || parent.disposition === 'discarded') throw Object.assign(new Error('Attachment parent discarded'), { code: 'OUTBOX_DISCARDED' });
            if (parent.disposition !== 'adopted') throw new Error('Attachment parent is pending');
            await assertPending();
            const messageId = String(parent.acceptedEvent.eventId);
            record.intent.payload.messageId = messageId;
            record.intent.payload.e2ee.messageId = messageId;
            record.intent.visibleTargetEventId = Number(messageId);
            await save({ intent: record.intent });
        }
        const completeRetainedUpload = async () => {
            return await this._enqueueRoomSend(record.roomId, async () => {
                const preparation = await prepareCompletion();
                if (preparation?.outcome === 'refused') return preparation;
                try { return await complete(); }
                catch (error) {
                    if (error.code === 'E2EE_APP_EVENT_RESERVATION_EXPIRED') {
                        record.provenUncommitted.push(record.prepared.requestData.encryptedAttachmentEvent);
                        await save({ provenUncommitted: record.provenUncommitted });
                        record.prepared = null;
                        record.upload.completionRequest = null;
                        await save({ prepared: record.prepared, upload: record.upload });
                        const replacement = await prepareCompletion();
                        if (replacement?.outcome === 'refused') return replacement;
                        return await complete();
                    }
                    throw error;
                }
            });
        };
        if (retained) {
            try { return await completeRetainedUpload(); }
            catch (error) {
                if (error.code !== ATTACHMENT_UPLOAD_REFUSAL_CODES.sessionMissing) throw error;
                retained = false;
                uploadId = null;
            }
        }
        if (uploadId === null) uploadId = await initializeUpload();
        await assertPending();
        const pending = { roomId: record.roomId, attachmentId: attachment.attachmentId,
            ciphertextSize: attachment.ciphertextSize, sessionLease: lease, connectionLease };
        this._pendingUploads.set(uploadId, pending);
        const unsubscribe = this.socketGateway.subscribe(() => {
            try { this.socketGateway.assertConnectionLease(connectionLease, 'attachment binary confirmation'); }
            catch (error) { this._rejectCompletion(uploadId, error); }
        });
        try {
            await assertPending();
            for (let index = 0; index * ROOM_UPLOAD_CHUNK_BYTES < attachment.ciphertextSize; index++) {
                await assertPending();
                this.socketGateway.assertConnectionLease(connectionLease, 'attachment chunk send');
                const bytes = base64UrlDecode(await this._cache.readOutboxChunk(record, index, context), 'outbox ciphertext chunk');
                this._assertSessionLease(lease, 'attachment chunk read');
                pending.chunkIndex = index;
                pending.finalChunk = (index + 1) * ROOM_UPLOAD_CHUNK_BYTES >= attachment.ciphertextSize;
                const acknowledged = this._createCompletion(uploadId);
                acknowledged.catch(() => {});
                const frame = encodeRoomUploadChunk({ kind: 'encrypted', uploadId, chunkIndex: index, bytes });
                await this.socketGateway.sendBinary(frame.buffer, { owner: this.source, uploadId, byteLength: frame.byteLength, connectionLease });
                await acknowledged;
                this.socketGateway.assertConnectionLease(connectionLease, 'attachment chunk stored');
            }
            this.socketGateway.assertConnectionLease(connectionLease, 'outbox binary stored');
            await assertPending();
            record.upload = { uploadId, completionRequest: null, binaryStored: true };
            await save({ upload: record.upload });
            retained = true;
            return await completeRetainedUpload();
        } finally {
            unsubscribe();
            this._rejectCompletion(uploadId, Object.assign(new Error('Attachment chunk owner retired'), { code: 'E2EE_UPLOAD_CANCELLED' }));
            this._pendingUploads.delete(uploadId);
            this._pendingUploadCompletions.delete(uploadId);
        }
        } finally {
            const pending = await owner.pending(record, context);
            if ((!retained || !pending) && uploadId !== null) {
                await this._request('e2eeDiscardEncryptedRoomFileUpload', { uploadId }, 'e2eeEncryptedRoomFileUploadDiscarded', { connectionLease });
            }
            if (uploadId !== null || retained) this._wakeCapacity(record.roomId);
        }
    }

    async createDownloadAuthorization(attachmentId, metadata = {}) {
        const roomId = requireString(metadata.roomId, 'metadata.roomId');
        const normalizedAttachmentId = requireString(attachmentId, 'attachmentId');
        const sessionLease = this._captureSessionLease(roomId);
        const serverProfileId = sessionLease.serverProfileId;
        const requesterDeviceId = sessionLease.deviceId;
        const ticketDto = await this._request('e2eeCreateEncryptedRoomAttachmentDownloadTicket', {
            serverProfileId,
            roomId,
            requesterDeviceId,
            attachmentId: normalizedAttachmentId
        }, RESPONSE_EVENTS.downloadTicket);
        this._assertSessionLease(sessionLease, 'after attachment download authorization');
        const ticketServerProfileId = requireString(ticketDto.serverProfileId, 'downloadTicket.serverProfileId');
        if (ticketServerProfileId !== serverProfileId) {
            throw new Error('[ConversationCryptoManager] download ticket serverProfileId mismatch');
        }
        const ticketAttachmentId = requireString(ticketDto.attachmentId, 'downloadTicket.attachmentId');
        if (ticketAttachmentId !== normalizedAttachmentId) {
            throw new Error('[ConversationCryptoManager] download ticket attachmentId mismatch');
        }
        const ticketRoomId = requireString(ticketDto.roomId, 'downloadTicket.roomId');
        if (ticketRoomId !== roomId) {
            throw new Error('[ConversationCryptoManager] download ticket roomId mismatch');
        }
        const ticket = requireString(ticketDto.ticket, 'downloadTicket.ticket');
        const downloadProof = await createEncryptedAttachmentDownloadProofHeader({
            worker: sessionLease.worker,
            deviceId: requesterDeviceId,
            proof: {
                version: ENCRYPTED_ATTACHMENT_DOWNLOAD_PROOF_VERSION,
                serverProfileId: ticketServerProfileId,
                roomId: ticketRoomId,
                attachmentId: ticketAttachmentId,
                ticket,
                requesterDeviceId,
                signedAt: new Date().toISOString()
            }
        });
        this._assertSessionLease(sessionLease, 'after attachment download proof signature');
        return {
            serverProfileId: ticketServerProfileId,
            roomId: ticketRoomId,
            attachmentId: ticketAttachmentId,
            expiresAt: requireString(ticketDto.expiresAt, 'downloadTicket.expiresAt'),
            headers: {
                'X-E2EE-Download-Ticket': ticket,
                'X-E2EE-Requester-Device-Id': requesterDeviceId,
                'X-E2EE-Download-Proof': downloadProof
            }
        };
    }

    _createCompletion(uploadId) {
        const normalizedUploadId = requireString(uploadId, 'uploadId');
        const existing = this._pendingUploadCompletions.get(normalizedUploadId);
        if (existing) {
            return existing.promise;
        }
        let resolveCompletion;
        let rejectCompletion;
        const completion = {
            promise: new Promise((resolve, reject) => {
                resolveCompletion = resolve;
                rejectCompletion = reject;
            }),
            resolve: resolveCompletion,
            reject: rejectCompletion
        };
        this._pendingUploadCompletions.set(normalizedUploadId, completion);
        return completion.promise;
    }

    _resolveCompletion(uploadId, value) {
        const normalizedUploadId = requireString(uploadId, 'uploadId');
        const completion = this._pendingUploadCompletions.get(normalizedUploadId);
        if (!completion) {
            return;
        }
        this._pendingUploadCompletions.delete(normalizedUploadId);
        completion.resolve(value);
    }

    _rejectCompletion(uploadId, error) {
        const normalizedUploadId = requireString(uploadId, 'uploadId');
        const completion = this._pendingUploadCompletions.get(normalizedUploadId);
        if (!completion) {
            return false;
        }
        this._pendingUploadCompletions.delete(normalizedUploadId);
        this._pendingUploads.delete(normalizedUploadId);
        completion.reject(error);
        return true;
    }

    _pendingEventIdentity(pending) {
        return Object.freeze({
            serverProfileId: pending.serverProfileId,
            eventKind: APPLICATION_EVENT_KIND,
            visibleEventType: 'attachment.add',
            roomId: pending.roomId,
            clientEventId: pending.clientEventId,
            mlsGroupId: pending.mlsGroupId,
            groupSequence: pending.groupSequence,
            epoch: pending.epoch,
            senderUserId: pending.senderUserId,
            senderDeviceId: pending.sessionLease.deviceId,
            recipientDeviceId: null,
            visibleTargetEventId: requireSafeInteger(Number(pending.messageId), 'pending.messageId', { min: 1 }),
            visibleTargetAttachmentId: pending.attachmentId,
            authenticatedData: pending.authenticatedData,
            mlsMessage: pending.mlsMessage,
            createdAt: pending.createdAt
        });
    }

    _assertStoredEventMatchesIdentity(stored, identity) {
        for (const [field, expectedValue] of Object.entries(identity)) {
            if (stored[field] !== expectedValue) {
                throw new Error(`[ConversationCryptoManager] encrypted upload event.${field} does not match upload identity`);
            }
        }
        return stored;
    }

    _findPendingForStoredEvent(event) {
        const stored = normalizeStoredEvent(event);
        if (
            stored.eventKind !== APPLICATION_EVENT_KIND ||
            stored.visibleEventType !== 'attachment.add'
        ) {
            return null;
        }
        for (const [uploadId, pending] of this._pendingUploads.entries()) {
            if (
                pending.roomId === stored.roomId &&
                pending.clientEventId === stored.clientEventId &&
                pending.mlsGroupId === stored.mlsGroupId &&
                pending.groupSequence === stored.groupSequence
                && stored.senderDeviceId === pending.sessionLease.deviceId
                && stored.visibleTargetEventId === requireSafeInteger(Number(pending.messageId), 'pending.messageId', { min: 1 })
                && stored.visibleTargetAttachmentId === pending.attachmentId
            ) {
                return Object.freeze({ uploadId, pending });
            }
        }
        return null;
    }

    _recordCompleted(uploadId, event, pending) {
        const normalizedUploadId = requireString(uploadId, 'uploadId');
        const stored = normalizeStoredEvent(event);
        const eventId = String(stored.eventId);
        const existing = this._completedUploadsByUploadId.get(normalizedUploadId);
        if (existing && existing.eventId !== eventId) {
            throw new Error('[ConversationCryptoManager] encrypted upload completion event changed for uploadId');
        }
        const isNewCompletion = !existing;
        if (isNewCompletion) {
            this._completedUploadsByUploadId.set(normalizedUploadId, {
                eventId,
                receipt: this._captureUploadReceipt(pending)
            });
        }
        const messageId = this._cache.getApplication(eventId)?.payload?.messageId || null;
        this._diagnosticsRecorder.recordCompletedEncryptedAttachmentUpload({
            uploadId: normalizedUploadId,
            eventId,
            roomId: stored.roomId,
            messageId,
            visibleEventType: stored.visibleEventType,
            groupSequence: stored.groupSequence,
            isNewCompletion
        });
    }
}

export default AttachmentUploads;

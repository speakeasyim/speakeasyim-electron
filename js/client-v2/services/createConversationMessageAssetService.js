import { EMPTY_MESSAGE_LIST, findMessage } from '../core/appStore/messagesReducer.js';
import { publishForumConversationEvent } from './createConversationEventOwner.js';
import { ROOM_CLASSIFICATION_REFUSED_CODE } from '../shared/preconditionErrorCodes.js';
import { runPlaintextForumOperation, forumResponseAuthority, bindForumResponseAuthority } from '../shared/plaintextForumWriteAdmission.js';
import {
    normalizeFileUploadCompletedDTO,
    normalizeLinkPreviewDTO,
    normalizeMessageAttachmentDTO,
    normalizeMessageAttachmentDeletedDTO
} from '../../../shared/chatDtoContract.mjs';
import { assertFileWithinUploadLimit } from '../shared/fileUploadBounds.js';
import { createForbiddenRoomDTOFieldSet } from '../../../shared/roomDtoForbiddenFields.mjs';
import { conversationRemoteRefusal } from '../core/appStore/conversationsReducer.js';

const ATTACHMENT_UPLOAD_TIMEOUT_MS = 180000;
const FORBIDDEN_ROOM_COMMAND_FIELDS = createForbiddenRoomDTOFieldSet();

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createConversationMessageAssetService requires ${dependencyName}`);
    }
}

function assertNoRoomCommandAliases(options, operationName) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error(`[ClientV2] ${operationName} requires one object payload`);
    }

    const forbidden = Object.keys(options).filter((key) => FORBIDDEN_ROOM_COMMAND_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw new Error(`[ClientV2] ${operationName} rejects room command alias fields: ${forbidden.join(', ')}`);
    }
}

function normalizeConversationId(value) {
    const normalized = (value || '');
    return normalized || null;
}

function normalizeText(value) {
    const normalized = String(value || '').trim();
    return normalized || null;
}

function normalizeKind(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized || null;
}

function resolveConversationRoomName(roomName, resolvedConversationRecord) {
    const normalizedRoomName = normalizeText(roomName);
    if (normalizedRoomName) {
        return normalizedRoomName;
    }

    const recordTitle = normalizeText(resolvedConversationRecord?.title);
    if (recordTitle) {
        return recordTitle;
    }

    return 'Conversation';
}

function resolveRawFileName(file, options) {
    if (options.filename) {
        return options.filename;
    }
    if (file?.name) {
        return file.name;
    }
    return '';
}

function resolveRawMimeType(file, options) {
    if (options.mimeType) {
        return options.mimeType;
    }
    if (file?.type) {
        return file.type;
    }
    return 'application/octet-stream';
}

function resolveDeletedAttachmentMessageId(deleteResult, messageId) {
    if (deleteResult?.messageId) {
        return deleteResult.messageId;
    }
    if (messageId) {
        return messageId;
    }
    return null;
}

function resolveDeletedAttachmentRoomId(deleteResult, context) {
    return requireMatchingResponseRoomId(deleteResult, context.roomId, 'deleteFileAttachment');
}

function resolveLinkPreviewRoomId(response, context) {
    return requireMatchingResponseRoomId(response, context.roomId, 'requestLinkPreview');
}

function requireMatchingResponseRoomId(response, expectedRoomId, operationName) {
    const responseRoomId = normalizeConversationId(response?.roomId);
    const normalizedExpectedRoomId = normalizeConversationId(expectedRoomId);
    if (!responseRoomId) {
        throw new Error(`[ClientV2] ${operationName} response requires roomId`);
    }
    if (normalizedExpectedRoomId && responseRoomId !== normalizedExpectedRoomId) {
        throw new Error(`[ClientV2] ${operationName} response roomId does not match request`);
    }
    return responseRoomId;
}

export function createConversationMessageAssetService(options = {}) {
    requireDependency(options.conversationTransport, 'conversationTransport');
    requireDependency(options.conversationEventOwner, 'conversationEventOwner');
    const conversationEventOwner = options.conversationEventOwner;
    for (const method of ['admitReply', 'captureReplyLease']) {
        if (typeof conversationEventOwner[method] !== 'function') throw new Error(`[ClientV2] createConversationMessageAssetService requires conversationEventOwner.${method}`);
    }
    requireDependency(options.getState, 'getState');
    requireDependency(options.waitForState, 'waitForState');
    requireDependency(options.dispatch, 'dispatch');

    if (typeof options.getRoomClassificationPins !== 'function') {
        throw new Error('[ClientV2] createConversationMessageAssetService requires getRoomClassificationPins');
    }
    const conversationTransport = options.conversationTransport;
    const getState = options.getState;
    const waitForState = options.waitForState;
    const dispatch = options.dispatch;
    if (typeof getState !== 'function') {
        throw new Error('[ClientV2] createConversationMessageAssetService requires getState');
    }
    if (typeof waitForState !== 'function') {
        throw new Error('[ClientV2] createConversationMessageAssetService requires waitForState');
    }
    if (typeof dispatch !== 'function') {
        throw new Error('[ClientV2] createConversationMessageAssetService requires dispatch');
    }

    function getConversationRows(state, roomId) {
        return state?.messages?.byRoomId?.[String(roomId)] ?? EMPTY_MESSAGE_LIST;
    }

    function getChatMessageRecord(state, messageId, roomId) {
        const normalizedMessageId = normalizeConversationId(messageId);
        const normalizedRoomId = normalizeConversationId(roomId);
        if (!normalizedMessageId || !normalizedRoomId) {
            return null;
        }

        const rows = getConversationRows(state, normalizedRoomId);
        const message = findMessage(rows, normalizedMessageId);
        return message
            ? {
                roomId: normalizedRoomId,
                message
            }
            : null;
    }

    function getForumMessageRecord(state, messageId, roomId) {
        const normalizedMessageId = normalizeConversationId(messageId);
        const normalizedRoomId = normalizeConversationId(roomId);
        if (!normalizedMessageId || !normalizedRoomId) {
            return null;
        }

        const messagesByThreadId = state?.forums?.byRoomId?.[normalizedRoomId]?.messagesByThreadId || {};
        for (const [threadId, rows] of Object.entries(messagesByThreadId)) {
            if (!Array.isArray(rows)) {
                continue;
            }
            const message = rows.find((row) => normalizeConversationId(row?.messageId) === normalizedMessageId) || null;
            if (message) {
                return {
                    roomId: normalizedRoomId,
                    threadId: normalizeConversationId(threadId),
                    message
                };
            }
        }
        return null;
    }

    function getStoredMessageRecord(state, messageId, context) {
        if (normalizeKind(context?.kind) === 'forum') {
            return getForumMessageRecord(state, messageId, context.roomId);
        }
        return getChatMessageRecord(state, messageId, context?.roomId);
    }

    function getMessageRecord(state, messageId, roomId) {
        return getChatMessageRecord(state, messageId, roomId);
    }

    function getMessagesRevision(state) {
        const revision = Number(state?.messages?.revision || 0);
        return Number.isFinite(revision) ? revision : 0;
    }

    function getForumsRevision(state) {
        const revision = Number(state?.forums?.revision || 0);
        return Number.isFinite(revision) ? revision : 0;
    }

    function getMessageAttachments(message) {
        return Array.isArray(message?.attachments)
            ? message.attachments.map((attachment) => normalizeMessageAttachmentDTO(attachment)).filter(Boolean)
            : [];
    }

    function getAttachmentId(attachment) {
        const normalized = normalizeMessageAttachmentDTO(attachment);
        return normalized?.id == null ? null : String(normalized.id);
    }

    function getRawFileName(file, assetOptions = {}) {
        return String(resolveRawFileName(file, assetOptions)).trim();
    }

    function resolveCanonicalRoomMaxFileSize(state, context) {
        const roomId = context?.roomId;
        return normalizeKind(context?.kind) === 'forum'
            ? state?.forums?.byRoomId?.[roomId]?.maxFileSize
            : state?.conversations?.byId?.[roomId]?.maxFileSize;
    }

    function captureUploadOperationLease(state) {
        const remoteGeneration = Number(state?.bootstrap?.remoteResetCount);
        const activeProfileId = normalizeConversationId(state?.serverProfiles?.activeProfileId);
        if (!Number.isSafeInteger(remoteGeneration) || remoteGeneration < 0 || !activeProfileId) {
            throw new Error('[ClientV2] uploadFileAttachment requires an active profile and remote generation');
        }
        return conversationEventOwner.captureReplyLease({ remoteGeneration, activeProfileId, forumAuthority: {} });
    }

    function assertCurrentUploadOperation(lease, operation = 'uploadFileAttachment') {
        const state = getState() || {};
        if (
            Number(state?.bootstrap?.remoteResetCount) !== lease.remoteGeneration ||
            normalizeConversationId(state?.serverProfiles?.activeProfileId) !== lease.activeProfileId
        ) {
            const error = new Error(`[ClientV2] ${operation} rejected because the active profile changed`);
            error.code = 'CLIENT_V2_UPLOAD_OPERATION_STALE';
            throw error;
        }
        return state;
    }

    function getRawMimeType(file, assetOptions = {}) {
        return String(resolveRawMimeType(file, assetOptions)).trim() || 'application/octet-stream';
    }

    function resolveConversationContext(assetOptions = {}) {
        assertNoRoomCommandAliases(assetOptions, 'Conversation command');
        const { roomId, roomName, kind } = assetOptions;
        const normalizedRoomId = normalizeConversationId(roomId);
        if (!normalizedRoomId) {
            throw new Error('[ClientV2] Conversation command requires canonical roomId');
        }

        const state = getState() || {};
        const resolvedConversationRecord = state.conversations?.byId?.[normalizedRoomId] || null;
        return {
            roomId: normalizedRoomId,
            roomName: resolveConversationRoomName(roomName, resolvedConversationRecord),
            kind: normalizeKind(kind) || normalizeKind(resolvedConversationRecord?.kind)
        };
    }

    function resolveOptionalConversationContext(assetOptions = {}) {
        return resolveConversationContext(assetOptions);
    }

    async function waitForMessagesRevision(previousRevision, predicate, waitOptions = {}) {
        await waitForState((state) => {
            const revision = getMessagesRevision(state);
            if (revision <= previousRevision) {
                return null;
            }

            if (typeof predicate !== 'function') {
                return state.messages;
            }

            return predicate(state);
        }, {
            timeoutMs: Number(waitOptions.timeoutMs || 10000),
            description: waitOptions.description || 'message state update'
        });

        return getState().messages;
    }

    async function waitForForumsRevision(previousRevision, predicate, waitOptions = {}) {
        await waitForState((state) => {
            const revision = getForumsRevision(state);
            if (revision <= previousRevision) {
                return null;
            }

            if (typeof predicate !== 'function') {
                return state.forums;
            }

            return predicate(state);
        }, {
            timeoutMs: Number(waitOptions.timeoutMs || 10000),
            description: waitOptions.description || 'forum state update'
        });

        return getState().forums;
    }

    async function uploadFileAttachment(assetOptions = {}) {
        const messageId = normalizeConversationId(assetOptions.messageId);

        const file = assetOptions.file || null;
        if (!file || typeof file.arrayBuffer !== 'function') {
            throw new Error('[ClientV2] uploadFileAttachment requires a File or Blob with arrayBuffer()');
        }

        const context = resolveConversationContext({
            ...assetOptions,
            messageId
        });
        const filename = getRawFileName(file, assetOptions);
        const mimeType = getRawMimeType(file, assetOptions);
        if (!filename) {
            throw new Error('[ClientV2] uploadFileAttachment requires filename');
        }

        const previousState = getState() || {};
        const lease = captureUploadOperationLease(previousState);
        const { size } = assertFileWithinUploadLimit({
            file,
            declaredSize: assetOptions.size,
            maxFileSize: resolveCanonicalRoomMaxFileSize(previousState, context),
            label: '[ClientV2] uploadFileAttachment'
        });
        const forumUpload = normalizeKind(context.kind) === 'forum';
        const previousRevision = forumUpload
            ? getForumsRevision(previousState)
            : getMessagesRevision(previousState);
        if ((forumUpload || messageId !== null) && !getStoredMessageRecord(previousState, messageId, context)) {
            throw new Error('[ClientV2] uploadFileAttachment requires an existing current-room parent message');
        }
        assertCurrentUploadOperation(lease);

        const forumAuthority = lease.forumAuthority;
        const emitPlaintext = emit => runPlaintextForumOperation({ authority: forumAuthority, state: getState(), target: { roomId: context.roomId },
            operation: 'uploadFileAttachment', getRoomClassificationPins: options.getRoomClassificationPins,
            emit: () => { assertCurrentUploadOperation(lease); return emit(); } });
        const upload = () => {
            assertCurrentUploadOperation(lease);
            return conversationTransport.uploadFile({
                roomId: context.roomId,
                messageId,
                operationId: assetOptions.operationId,
                kind: context.kind,
                filename,
                mimeType,
                size,
                file,
                timeoutMs: Number(assetOptions.timeoutMs || ATTACHMENT_UPLOAD_TIMEOUT_MS),
                signal: assetOptions.signal,
                onCommitStart: assetOptions.onCommitStart,
                emitPlaintext
            });
        };
        const uploadResult = forumUpload ? await emitPlaintext(upload) : await upload();
        if (uploadResult?.outcome === 'refused') return uploadResult;
        assertCurrentUploadOperation(lease);
        if (uploadResult?.status === 'queued' || uploadResult?.status === 'indeterminate') return uploadResult;

        let completed;
        if (forumUpload) {
            const admitted = await conversationEventOwner.admitReply({ name: 'uploadForumFileAttachment', roomId: context.roomId, messageId }, bindForumResponseAuthority(uploadResult, lease.forumAuthority), lease);
            assertCurrentUploadOperation(lease);
            if (admitted?.outcome === 'refused') return admitted;
            completed = admitted;
        } else {
            const exactCompletionFields = ['uploadId', 'messageId', 'roomId', 'success', 'file'];
            if (
                !uploadResult ||
                typeof uploadResult !== 'object' ||
                Array.isArray(uploadResult) ||
                Object.keys(uploadResult).length !== exactCompletionFields.length ||
                exactCompletionFields.some((fieldName) => !Object.prototype.hasOwnProperty.call(uploadResult, fieldName))
            ) {
                throw new Error('[ClientV2] uploadFileAttachment transport result must be an exact FileUploadCompletedDTO');
            }
            completed = normalizeFileUploadCompletedDTO(uploadResult);
            if (
                !completed ||
                completed.success !== true ||
                !normalizeConversationId(completed.uploadId) ||
                normalizeConversationId(completed.messageId) !== messageId ||
                normalizeConversationId(completed.roomId) !== context.roomId ||
                !completed.file?.id
            ) {
                throw new Error('[ClientV2] uploadFileAttachment transport result is not a matching FileUploadCompletedDTO');
            }
        }
        const expectedFileId = getAttachmentId(completed.file);

        const waitForUploadState = forumUpload ? waitForForumsRevision : waitForMessagesRevision;
        const updatedStateSlice = await waitForUploadState(previousRevision, (state) => {
            assertCurrentUploadOperation(lease, 'uploadFileAttachment state wait');
            const message = getStoredMessageRecord(state, messageId, context)?.message || null;
            const attachments = getMessageAttachments(message);
            return attachments.some((attachment) => String(attachment.id) === expectedFileId)
                ? (forumUpload ? state.forums : state.messages)
                : null;
        }, {
            timeoutMs: Number(assetOptions.timeoutMs || ATTACHMENT_UPLOAD_TIMEOUT_MS),
            description: `file attachment upload for ${messageId}`
        });
        assertCurrentUploadOperation(lease);
        const confirmedMessage = forumUpload
            ? getForumMessageRecord({ forums: updatedStateSlice }, messageId, context.roomId)?.message || null
            : getMessageRecord({ messages: updatedStateSlice }, messageId, context.roomId)?.message || null;
        const confirmedFile = getMessageAttachments(confirmedMessage)
            .find((attachment) => String(attachment.id) === expectedFileId) || null;
        if (!confirmedFile) {
            throw new Error('[ClientV2] uploadFileAttachment completion was not confirmed in current profile state');
        }

        return normalizeFileUploadCompletedDTO({
            uploadId: completed.uploadId,
            messageId,
            roomId: context.roomId,
            success: true,
            file: confirmedFile
        });
    }

    async function listMessageAttachments(assetOptions = {}) {
        const messageId = normalizeConversationId(assetOptions.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] listMessageAttachments requires messageId');
        }

        const context = resolveConversationContext({
            ...assetOptions,
            messageId
        });
        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const listResult = await conversationTransport.listMessageAttachments({
            roomId: context.roomId,
            messageId,
            kind: context.kind
        });
        const attachments = Array.isArray(listResult?.attachments)
            ? listResult.attachments.map((attachment) => normalizeMessageAttachmentDTO(attachment)).filter(Boolean)
            : [];

        if (attachments.length > 0 && getMessageRecord(getState(), messageId, context.roomId)) {
            const expectedIds = attachments.map(getAttachmentId).filter(Boolean);
            await waitForMessagesRevision(previousRevision, (state) => {
                const message = getMessageRecord(state, messageId, context.roomId)?.message || null;
                const stateAttachments = getMessageAttachments(message);
                if (expectedIds.length === 0) {
                    return stateAttachments.length >= attachments.length ? state.messages : null;
                }
                const stateIds = new Set(stateAttachments.map(getAttachmentId).filter(Boolean));
                return expectedIds.every((fileId) => stateIds.has(fileId))
                    ? state.messages
                    : null;
            }, {
                timeoutMs: Number(assetOptions.timeoutMs || 10000),
                description: `message attachment list for ${messageId}`
            });
        }

        return {
            messageId,
            roomId: requireMatchingResponseRoomId(listResult, context.roomId, 'listMessageAttachments'),
            attachments,
            totalCount: Number.isFinite(Number(listResult?.totalCount))
                ? Number(listResult.totalCount)
                : attachments.length,
            totalSize: Number.isFinite(Number(listResult?.totalSize))
                ? Number(listResult.totalSize)
                : attachments.reduce((sum, attachment) => sum + Number(attachment.size || 0), 0)
        };
    }

    async function deleteFileAttachment(assetOptions = {}) {
        const fileId = normalizeConversationId(assetOptions.fileId);
        if (!fileId) {
            throw new Error('[ClientV2] deleteFileAttachment requires fileId');
        }
        const messageId = normalizeConversationId(assetOptions.messageId);
        if (!messageId) {
            throw new Error('[ClientV2] deleteFileAttachment requires messageId');
        }
        const previousState = getState();
        const context = resolveOptionalConversationContext({
            ...assetOptions,
            messageId
        });
        const accessRefusal = conversationRemoteRefusal(previousState.conversations?.byId?.[context.roomId]);
        if (accessRefusal) return accessRefusal;
        const previousRevision = getMessagesRevision(previousState);
        let filename = normalizeText(assetOptions.filename);
        if (!filename) {
            filename = 'attachment';
        }
        const deleteResult = await conversationTransport.deleteFileAttachment({
            fileId,
            metadata: {
                kind: context.kind,
                roomId: context.roomId,
                messageId,
                filename
            }
        });
        if (deleteResult?.outcome === 'refused' || deleteResult?.status === 'queued' || deleteResult?.status === 'indeterminate') return deleteResult;
        const deletedRoomId = resolveDeletedAttachmentRoomId(deleteResult, context);
        const deletion = normalizeMessageAttachmentDeletedDTO({
            ...deleteResult,
            fileId,
            messageId: resolveDeletedAttachmentMessageId(deleteResult, messageId),
            roomId: deletedRoomId
        });

        const resolvedMessageId = normalizeConversationId(deletion?.messageId || messageId);
        const resolvedRoomId = normalizeConversationId(deletion?.roomId);
        if (resolvedMessageId && resolvedRoomId && getMessageRecord(previousState, resolvedMessageId, resolvedRoomId)) {
            await waitForMessagesRevision(previousRevision, (state) => {
                const message = getMessageRecord(state, resolvedMessageId, resolvedRoomId)?.message || null;
                const attachments = getMessageAttachments(message);
                return attachments.some((attachment) => String(attachment.id) === String(fileId))
                    ? null
                    : state.messages;
            }, {
                timeoutMs: Number(assetOptions.timeoutMs || 10000),
                description: `file attachment deletion for ${fileId}`
            });
        }

        return deletion;
    }

    async function requestLinkPreview(assetOptions = {}) {
        const url = String(assetOptions.url || '').trim();
        if (!url) {
            throw new Error('[ClientV2] requestLinkPreview requires url');
        }

        const messageId = normalizeConversationId(assetOptions.messageId);
        const context = resolveOptionalConversationContext({
            ...assetOptions,
            messageId
        });
        const previousState = getState();
        const previousRevision = getMessagesRevision(previousState);
        const baseMessageMutationRevision = Number(
            previousState?.messages?.mutationRevisionByRoomId?.[context.roomId] || 0
        );
        const remoteGeneration = Number(previousState?.bootstrap?.remoteResetCount || 0);
        const loadPreview = authority => conversationTransport.requestLinkPreview({
            roomId: context.roomId, messageId, url, kind: context.kind
        }, authority);
        const response = normalizeKind(context.kind) === 'forum'
            ? await runPlaintextForumOperation({ state: getState(), target: { roomId: context.roomId },
                operation: 'requestLinkPreview', getRoomClassificationPins: options.getRoomClassificationPins, emit: loadPreview })
            : await loadPreview();
        if (response?.outcome === 'refused') return response;
        const preview = normalizeLinkPreviewDTO(response?.preview);
        const responseRoomId = resolveLinkPreviewRoomId(response, context);
        if (messageId && context.roomId && preview) {
            const publish = () => dispatch({
                type: 'chat/inboundEventAccepted',
                payload: {
                    source: 'client-v2-conversation-transport',
                    eventName: 'linkPreviewResponse',
                    canonicalName: 'LinkPreviewResponseDTO',
                    direction: 'response',
                    receivedAt: new Date().toISOString(),
                    remoteGeneration,
                    baseMessageMutationRevision,
                    dto: {
                        ...response,
                        messageId,
                        roomId: responseRoomId,
                        url,
                        preview
                    }
                }
            });
            if (normalizeKind(context.kind) === 'forum') {
                const publication = await publishForumConversationEvent({ dto: { roomId: responseRoomId }, authority: forumResponseAuthority(response), getState,
                    getRoomClassificationPins: options.getRoomClassificationPins, publish,
                    refuse: roomIds => Object.freeze({ outcome: 'refused', code: ROOM_CLASSIFICATION_REFUSED_CODE, roomId: roomIds[0] })
                });
                if (publication?.outcome === 'refused') return publication;
            } else publish();
            await waitForMessagesRevision(previousRevision, (state) => {
                const message = getMessageRecord(state, messageId, context.roomId)?.message || null;
                const previews = Array.isArray(message?.linkPreviews) ? message.linkPreviews : [];
                return previews.some((entry) => String(entry?.url || '') === url)
                    ? state.messages
                    : null;
            }, {
                timeoutMs: Number(assetOptions.timeoutMs || 15000),
                description: `link preview update for ${messageId}`
            });
        }
        return {
            url,
            messageId,
            roomId: responseRoomId,
            requestedAt: response?.requestedAt || null,
            preview
        };
    }

    return Object.freeze({
        uploadFileAttachment,
        listMessageAttachments,
        deleteFileAttachment,
        requestLinkPreview
    });
}

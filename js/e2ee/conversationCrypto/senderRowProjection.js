import { ValidationRefusal } from '../clientRecordContract.js';
import { createChatSocketContractRegistry } from '../../client-v2/socket/createChatSocketContractRegistry.js';
import { isBetterAuthId, isUuidId } from '../../../shared/idFamilyContract.mjs';

const registry = createChatSocketContractRegistry();

export function validateSenderEnvelope(eventName, data) {
    try {
        return registry.validateEnvelope({ event: eventName, direction: 'push', data });
    } catch (error) {
        return { accepted: false, reason: 'validation-exception', errors: [error.message] };
    }
}

export function buildSetAsideRow(dto) {
    return {
        id: dto.id,
        roomId: dto.roomId,
        createdAt: dto.createdAt,
        forumThreadId: null,
        clientEventId: isUuidId(dto.clientEventId) ? dto.clientEventId : null,
        userId: isBetterAuthId(dto.userId) ? dto.userId : null,
        userDisplayName: typeof dto.userDisplayName === 'string' ? dto.userDisplayName : 'User',
        avatarUrl: dto.avatarUrl,
        avatarVersion: dto.avatarVersion,
        avatarHash: dto.avatarHash,
        avatarMimeType: dto.avatarMimeType,
        avatarFileSize: dto.avatarFileSize,
        avatarUpdatedAt: dto.avatarUpdatedAt,
        message: typeof dto.message === 'string' ? dto.message : '',
        type: 'text',
        editedAt: null,
        editedBy: null,
        deletedAt: null,
        deletedBy: null,
        replyToId: null,
        replyTo: null,
        metadata: {},
        mentions: [],
        reactions: [],
        attachments: [],
        linkPreviews: [],
        isOwn: dto.isOwn === true,
        source: dto.source,
        owner: dto.owner,
        e2ee: { ...dto.e2ee, decryptionState: 'set-aside' }
    };
}

export function buildSenderRowData(build) {
    try {
        return { status: 'built', data: build() };
    } catch (refusal) {
        if (!(refusal instanceof ValidationRefusal)) throw refusal;
        return { status: 'refused', refusal };
    }
}

function projectSetAsideRow(eventName, identity, setAside) {
    const placeholder = buildSetAsideRow(identity);
    const placeholderValidation = validateSenderEnvelope(eventName, placeholder);
    if (!placeholderValidation.accepted) {
        throw new Error(`[ConversationCryptoManager] set-aside row failed the ChatMessageDTO contract: ${placeholderValidation.reason}`);
    }
    return { data: placeholder, setAside: Object.freeze(setAside) };
}

export function projectSenderMessageRow(eventName, built, identity) {
    if (built.status === 'refused') {
        return projectSetAsideRow(eventName, identity, { reason: 'payload-refused', errors: [built.refusal.message] });
    }
    const validation = validateSenderEnvelope(eventName, built.data);
    if (validation.accepted) return { data: built.data, setAside: null };
    return projectSetAsideRow(eventName, built.data, { reason: validation.reason, errors: validation.errors });
}

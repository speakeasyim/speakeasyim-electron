import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { sendSocketMessage } from '../../socketMessageUtils.js';
import { assertExactSocketData } from '../roomDtoValidation.js';

const ASSERT_CONVERSATION_ACCESS_DTO_FIELDS = Object.freeze([
    'roomId',
    'allowed',
    'reason',
    'roomType',
    'encryptionMode'
]);

function requireCanonicalRoomId(value) {
    if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
        throw new Error('assertConversationAccess requires canonical roomId');
    }
    return value;
}

function assertExactObject(value, label, fields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const allowed = new Set(fields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    return value;
}

function assertConversationAccessDTO(value) {
    assertExactObject(value, 'ConversationAccessAssertedDTO', ASSERT_CONVERSATION_ACCESS_DTO_FIELDS);
    if (value.allowed !== true) {
        throw new Error('ConversationAccessAssertedDTO.allowed must be true');
    }
    requireCanonicalRoomId(value.roomId);
    if (typeof value.reason !== 'string' || value.reason.length === 0 || value.reason.trim() !== value.reason) {
        throw new Error('ConversationAccessAssertedDTO.reason must be canonical non-empty string');
    }
    if (!['voice', 'text', 'forum'].includes(value.roomType)) {
        throw new Error('ConversationAccessAssertedDTO.roomType must be canonical');
    }
    const expectedEncryptionMode = value.roomType === 'text'
        ? 'mls_v2'
        : value.roomType === 'forum'
            ? 'plaintext_forum'
            : 'media_mls_v1';
    if (value.encryptionMode !== expectedEncryptionMode) {
        throw new Error('ConversationAccessAssertedDTO.encryptionMode must match canonical roomType');
    }
    return value;
}

export class AssertConversationAccessHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.handlerName = 'AssertConversationAccessHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CHAT_READ;
    }

    getMetadata() {
        return {
            event: 'assertConversationAccess',
            category: 'chat',
            description: 'Authoritatively assert room conversation read access before opening a conversation',
            requiresAuth: true
        };
    }

    async validateMessage(message) {
        await super.validateMessage(message, {});
        const data = assertExactSocketData(message, 'assertConversationAccess', ['roomId'], {
            requiredFields: ['roomId']
        });
        requireCanonicalRoomId(data.roomId);
    }

    async execute(socket, message, context) {
        const roomId = requireCanonicalRoomId(message.data.roomId);
        const access = await requireRoomAccess({
            userId: context.user.id,
            roomId,
            action: 'read',
            surface: 'conversation_open'
        });
        const data = assertConversationAccessDTO({
            roomId,
            allowed: true,
            reason: access.reason,
            roomType: access.policy.roomType,
            encryptionMode: access.policy.encryptionMode
        });
        await sendSocketMessage(socket, {
            event: 'conversationAccessAsserted',
            data,
            id: message.id
        });
        return data;
    }
}

export default AssertConversationAccessHandler;
